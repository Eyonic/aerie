import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams, useParams } from 'react-router-dom';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatRelative, debounce, parseUtcTs } from '../lib/utils';
import { toast, useAuth } from '../lib/store';
import { PageLoader, EmptyState, PageHeader, Modal, Menu, Spinner, Badge, ConfirmModal } from '../components/ui';
import { voice, type Recorder } from '../lib/voice';
import type { DocMeta, TranslationCapabilities, TranslationPreferences } from '../lib/model';
import {
  clearRecoveryDraftIfContent, downloadRecoveryDraft, loadRecoveryDraft, saveRecoveryDraft, type RecoveryDraft,
} from '../lib/recovery-drafts';
import {
  commitOfflineEditableSync, getOfflineEditable, listOfflineEditables, markOfflineEditableConflict,
  markOfflineEditableDirty, moveOfflineEditable, pinOfflineEditable, refreshOfflineEditable,
  removeOfflineEditable, resolveOfflineEditableChoice, syncOfflineEditable, type OfflineEditableCopy,
} from '../lib/offline-editables';
import { officeErrorMessage } from '../lib/office-errors';
import { sanitizeHtml } from '../lib/sanitize-html';
import { TONE } from '../lib/tones';
import { onBackLayerEntry } from '../lib/back-close';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const DOCS_DIR = '/Documents';
const OFFICE_DOC_RE = /\.(docx|odt)$/i;
const BINARY_DOC_RE = /\.(docx|odt|doc|rtf)$/i;

function decodeId(id?: string): string | null {
  if (!id) return null;
  try {
    const s = id.replace(/-/g, '+').replace(/_/g, '/');
    return decodeURIComponent(escape(atob(s)));
  } catch {
    return null;
  }
}

const DOC_EXT_RE = /\.(cbxdoc|md|markdown|txt|html?)$/i;

function baseName(path: string): string {
  const n = path.split('/').filter(Boolean).pop() || 'Untitled';
  return n.replace(DOC_EXT_RE, '');
}

function extOf(path: string): string {
  const n = path.split('/').filter(Boolean).pop() || '';
  const m = n.match(DOC_EXT_RE);
  return m ? m[0] : '';
}

// local-time "YYYY-MM-DD HH:MM" (matches the "Saved" indicator, not UTC)
function localStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|txt)$/i.test(path);
}

function isPlainTextPath(path: string): boolean {
  return /\.txt$/i.test(path);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inlineToHtml(s: string, links = true): string {
  // Code and addresses are set aside, so a * or ~~ inside them stays as written.
  const kept: string[] = [];
  const keep = (html: string) => `\uE000${kept.push(html) - 1}\uE001`;
  let out = escapeHtml(s).replace(/"/g, '&quot;').replace(/`([^`]+)`/g, (_m, code) => keep(`<code>${code}</code>`));
  if (links) out = out
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt, src) => keep(`<img alt="${alt}" src="${src}">`))
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, text, href) => `${keep(`<a href="${href}">`)}${text}</a>`);
  out = out
    .replace(/\*\*(?=\s*[^*\s])([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*(?=\s*[^*\s])([^*]+)\*/g, '$1<em>$2</em>')
    .replace(/~~(?=\s*[^~\s])([^~]+)~~/g, '<s>$1</s>')
    .replace(/&lt;u&gt;([\s\S]+?)&lt;\/u&gt;/g, '<u>$1</u>');
  const restore = (html: string): string => html.replace(/\uE000(\d+)\uE001/g, (m, n) => (kept[n] === undefined ? m : restore(kept[n])));
  return restore(out);
}

const LIST_LINE = /^(\s*)(?:([-*+])|(\d+)\.)\s+(?:\[([ xX])\]\s+)?(.*)$/;
const RULE_LINE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_LINE = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;

// ---- markdown -> html (used when opening .md files or applying AI text) ----
export function markdownToHtml(md: string): string {
  const src = (md || '').replace(/\r\n/g, '\n');
  // already-html content stored in an .md? pass through lightly.
  if (/^\s*<(?:p|div|h[1-6]|ul|ol|table|blockquote|pre|img|hr|br)\b/i.test(src)) return src;
  const lines = src.split('\n');
  const out: string[] = [];
  let i = 0;
  const indentOf = (line: string) => line.match(/^\s*/)![0].replace(/\t/g, '    ').length;
  const startsBlock = (at: number) => /^\s*(```|>|#{1,6}\s)/.test(lines[at]) || RULE_LINE.test(lines[at])
    || LIST_LINE.test(lines[at]) || (TABLE_LINE.test(lines[at]) && TABLE_RULE.test(lines[at + 1] || ''));
  // One list level; deeper lines become a list inside the item above them.
  const readList = (): string => {
    const first = lines[i].match(LIST_LINE)!;
    const indent = indentOf(lines[i]);
    const kind = (m: RegExpMatchArray) => (m[3] ? 'ol' : m[4] !== undefined ? 'task' : 'ul');
    const type = kind(first);
    let html = type === 'ol' ? (first[3] === '1' ? '<ol>' : `<ol start="${Number(first[3])}">`) : type === 'task' ? '<ul class="cbx-tasklist">' : '<ul>';
    while (i < lines.length) {
      const m = lines[i].match(LIST_LINE);
      if (!m || indentOf(lines[i]) < indent || (indentOf(lines[i]) < indent + 2 && kind(m) !== type)) break;
      i++;
      html += type === 'task' ? `<li data-checked="${/x/i.test(m[4] || '')}">` : '<li>';
      let text = m[5];
      while (i < lines.length && lines[i].trim() && indentOf(lines[i]) >= indent + 2 && !startsBlock(i)) text += ` ${lines[i++].trim()}`;
      html += inlineToHtml(text);
      while (i < lines.length && LIST_LINE.test(lines[i]) && indentOf(lines[i]) >= indent + 2) html += readList();
      html += '</li>';
    }
    return html + (type === 'ol' ? '</ol>' : '</ul>');
  };
  while (i < lines.length) {
    const line = lines[i];
    let m: RegExpMatchArray | null;
    if (/^```/.test(line.trim())) {
      i++;
      const buf: string[] = [];
      while (i < lines.length && !/^```/.test(lines[i].trim())) { buf.push(lines[i]); i++; }
      out.push('<pre><code>' + escapeHtml(buf.join('\n')) + '</code></pre>');
    } else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      out.push(`<h${m[1].length}>${inlineToHtml(m[2])}</h${m[1].length}>`);
    } else if (RULE_LINE.test(line)) {
      out.push('<hr>');
    } else if (LIST_LINE.test(line)) {
      out.push(readList());
      continue;
    } else if (/^>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^>/.test(lines[i])) { buf.push(inlineToHtml(lines[i].replace(/^>\s?/, '').trimEnd())); i++; }
      out.push(`<blockquote>${buf.join('<br>')}</blockquote>`);
      continue;
    } else if (TABLE_LINE.test(line) && TABLE_RULE.test(lines[i + 1] || '')) {
      let html = '<table class="cbx-table"><tbody>';
      for (let row = 0; i < lines.length && TABLE_LINE.test(lines[i]); i++, row++) {
        if (row === 1) continue;
        const cells = lines[i].trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
        html += '<tr>' + cells.map(cell => `<td>${inlineToHtml(cell) || '<br>'}</td>`).join('') + '</tr>';
      }
      out.push(html + '</tbody></table>');
      continue;
    } else if (line.trim() !== '') {
      // Lines that follow each other stay together, without a blank line between them.
      const buf = [line.trim()];
      while (i + 1 < lines.length && lines[i + 1].trim() && !startsBlock(i + 1)) buf.push(lines[++i].trim());
      out.push(`<p>${buf.map(part => inlineToHtml(part)).join('<br>')}</p>`);
    }
    i++;
  }
  return out.join('\n');
}

const BLOCK_TAGS = /^(P|DIV|SECTION|ARTICLE|H[1-6]|UL|OL|LI|TABLE|TR|TD|TH|BLOCKQUOTE|PRE)$/;

// ---- html -> markdown (used when saving .md files). `plain` is for .txt: every
// line stays one line and spaces stay as typed. ----
export function htmlToMarkdown(html: string, plain = false): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const nodesToMd = (nodes: Node[]): string => {
    let out = '';
    nodes.forEach((n) => {
      if (n.nodeType === 3) { out += plain ? (n.textContent || '').replace(/\u00a0/g, ' ') : (n.textContent || '').replace(/\s+/g, ' '); return; }
      if (n.nodeType !== 1) return;
      const el = n as HTMLElement; const t = el.tagName; const inner = nodesToMd(Array.from(el.childNodes));
      const mark = (m: string) => (inner.trim() ? `${m}${inner}${m}` : inner);
      if (t === 'STRONG' || t === 'B') out += mark('**');
      else if (t === 'EM' || t === 'I') out += mark('*');
      else if (t === 'U') out += `<u>${inner}</u>`;
      else if (t === 'S' || t === 'STRIKE' || t === 'DEL') out += mark('~~');
      else if (t === 'CODE') out += '`' + (el.textContent || '') + '`';
      else if (t === 'A') out += `[${inner}](${el.getAttribute('href') || ''})`;
      else if (t === 'IMG') out += `![${el.getAttribute('alt') || ''}](${el.getAttribute('src') || ''})`;
      else if (t === 'BR') out += plain ? '\n' : '  \n';
      // Two paragraphs in one list item or cell must not run together.
      else out += (BLOCK_TAGS.test(t) && out && !/\s$/.test(out) ? ' ' : '') + inner;
    });
    return out;
  };
  const inlineMd = (node: Node) => nodesToMd(Array.from(node.childNodes));
  const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim();
  const acc: string[] = [];
  const gap = () => { if (!plain) acc.push(''); };
  const paragraph = (text: string) => { acc.push(plain ? text.replace(/\n$/, '') : text.trim()); gap(); };
  const listToMd = (list: HTMLElement, indent: string) => {
    const task = list.classList.contains('cbx-tasklist');
    let number = Number(list.getAttribute('start')) || 1;
    Array.from(list.childNodes).forEach((item) => {
      const el = item as HTMLElement;
      if (el.nodeType === 3) { if (el.textContent?.trim()) acc.push(`${indent}- ${oneLine(el.textContent)}`); return; }
      if (el.tagName === 'UL' || el.tagName === 'OL') { listToMd(el, indent + '    '); return; }
      const nested = Array.from(el.childNodes).filter(n => /^(UL|OL)$/.test((n as HTMLElement).tagName || '')) as HTMLElement[];
      const text = oneLine(nodesToMd(Array.from(el.childNodes).filter(n => !nested.includes(n as HTMLElement))));
      const bullet = list.tagName === 'OL' ? `${number++}.` : task ? `- [${el.getAttribute('data-checked') === 'true' ? 'x' : ' '}]` : '-';
      acc.push(`${indent}${bullet} ${text}`);
      nested.forEach(child => listToMd(child, indent + '    '));
    });
  };
  const block = (n: Node) => {
    if (n.nodeType === 3) { const t = n.textContent || ''; if (t.trim()) paragraph(plain ? t : t.trim()); return; }
    if (n.nodeType !== 1) return;
    const el = n as HTMLElement; const t = el.tagName;
    if (/^H[1-6]$/.test(t)) { acc.push('#'.repeat(+t[1]) + ' ' + oneLine(inlineMd(el))); gap(); }
    else if (t === 'BLOCKQUOTE') { acc.push(inlineMd(el).trim().split('\n').map(line => `> ${line}`).join('\n')); gap(); }
    else if (t === 'PRE') {
      el.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
      acc.push('```', (el.textContent || '').replace(/\n$/, ''), '```'); gap();
    } else if (t === 'HR') { acc.push('---'); gap(); }
    else if (t === 'UL' || t === 'OL') { listToMd(el, ''); gap(); }
    else if (t === 'TABLE') {
      el.querySelectorAll('tr').forEach((tr, ri) => {
        const cells = Array.from(tr.children).map((td) => oneLine(inlineMd(td)).replace(/\|/g, '\\|'));
        acc.push('| ' + cells.join(' | ') + ' |');
        if (ri === 0) acc.push('| ' + cells.map(() => '---').join(' | ') + ' |');
      });
      gap();
    } else if (Array.from(el.children).some(child => BLOCK_TAGS.test(child.tagName))) blocks(el);
    else paragraph(nodesToMd(t === 'P' || t === 'DIV' ? Array.from(el.childNodes) : [el]));
  };
  // Loose text and its bold or linked words form one line together.
  const blocks = (parent: ParentNode & Node) => {
    let run: Node[] = [];
    const flush = () => {
      const text = nodesToMd(run);
      if (text.trim()) paragraph(text);
      run = [];
    };
    Array.from(parent.childNodes).forEach((n) => {
      const el = n as HTMLElement;
      if (n.nodeType === 3 || (n.nodeType === 1 && el.tagName !== 'HR' && !BLOCK_TAGS.test(el.tagName) && !el.querySelector('p,div,ul,ol,table,h1,h2,h3,h4,h5,h6,blockquote,pre'))) run.push(n);
      else { flush(); block(n); }
    });
    flush();
  };
  blocks(tpl.content);
  if (plain) return acc.join('\n');
  return acc.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export function plainTextToHtml(text: string): string {
  return text.replace(/\r\n/g, '\n').split('\n').map((line) => {
    const html = `<p>${inlineToHtml(line, false) || '<br>'}</p>`;
    // Show marks as bold or code only when saving gives back the same line.
    return !/[*~`<]/.test(line) || htmlToMarkdown(html, true) === line ? html : `<p>${escapeHtml(line)}</p>`;
  }).join('');
}

function toEditorHtml(path: string, raw: string): string {
  return sanitizeHtml(isPlainTextPath(path) ? plainTextToHtml(raw) : isMarkdownPath(path) ? markdownToHtml(raw) : raw);
}

function toFileContent(path: string, html: string): string {
  return isMarkdownPath(path) ? htmlToMarkdown(html, isPlainTextPath(path)) : html;
}

const MicIcon = ({ size = 17 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="2.5" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3.5M8.5 21.5h7" />
  </svg>
);

// ---------------------------------------------------------------------------
// AI actions catalog
// ---------------------------------------------------------------------------
type AiAction = { key: string; label: string; icon: React.ReactNode; desc: string; replace: boolean; targetLanguage?: string };
const AI_ACTIONS: AiAction[] = [
  { key: 'summarize', label: 'Summarize', icon: <Icon.Sparkles size={15} />, desc: 'Condense to key points', replace: false },
  { key: 'improve', label: 'Improve writing', icon: <Icon.Edit size={15} />, desc: 'Polish clarity & flow', replace: true },
  { key: 'spelling', label: 'Fix spelling', icon: <Icon.Check size={15} />, desc: 'Correct typos', replace: true },
  { key: 'grammar', label: 'Fix grammar', icon: <Icon.Check size={15} />, desc: 'Correct grammar', replace: true },
  { key: 'professional', label: 'Make professional', icon: <Icon.Shield size={15} />, desc: 'Formal tone', replace: true },
  { key: 'shorter', label: 'Make shorter', icon: <Icon.ChevronLeft size={15} />, desc: 'Trim it down', replace: true },
  { key: 'longer', label: 'Make longer', icon: <Icon.ChevronRight size={15} />, desc: 'Expand & elaborate', replace: true },
  { key: 'explain', label: 'Explain', icon: <Icon.Info size={15} />, desc: 'Explain in plain terms', replace: false },
  { key: 'outline', label: 'Outline', icon: <Icon.List size={15} />, desc: 'Structured outline', replace: false },
  { key: 'title', label: 'Generate title', icon: <Icon.Star size={15} />, desc: 'Suggest a title', replace: false },
  { key: 'contradictions', label: 'Find contradictions', icon: <Icon.Warning size={15} />, desc: 'Spot inconsistencies', replace: false },
  { key: 'clean', label: 'Clean up notes', icon: <Icon.Bolt size={15} />, desc: 'Tidy rough notes', replace: false },
];

function translatedLanguageName(code: string): string {
  try { return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code; }
  catch { return code; }
}

// A toolbar button that is switched on.
const tbOn = 'control-on bg-ink-700 !text-brand-400';

const TEXT_COLORS = ['#ffffff', '#f87171', '#fb923c', '#fbbf24', '#34d399', '#22d3ee', '#818cf8', '#f472b6', '#a855f7', '#94a3b8'];
const HILITE_COLORS = ['#fde68a', '#fca5a5', '#a7f3d0', '#a5f3fc', '#c4b5fd', '#f9a8d4', '#fecaca', '#fef08a'];

// ---- slash "/" quick-insert commands ----
type SlashItem = { key: string; label: string; hint: string; keywords: string; icon: React.ReactNode };
const SLASH_ITEMS: SlashItem[] = [
  { key: 'h1', label: 'Heading 1', hint: 'Large section title', keywords: 'title h1', icon: <span className="font-bold text-[15px]">H1</span> },
  { key: 'h2', label: 'Heading 2', hint: 'Medium section title', keywords: 'subtitle h2', icon: <span className="font-bold text-[13px]">H2</span> },
  { key: 'h3', label: 'Heading 3', hint: 'Small section title', keywords: 'h3', icon: <span className="font-semibold text-[12px]">H3</span> },
  { key: 'ul', label: 'Bulleted list', hint: 'A simple bullet list', keywords: 'bullet unordered ul', icon: <Icon.List size={15} /> },
  { key: 'ol', label: 'Numbered list', hint: 'An ordered list', keywords: 'number ordered ol', icon: <span className="text-[12px] font-semibold">1.</span> },
  { key: 'task', label: 'Checklist', hint: 'Track tasks with checkboxes', keywords: 'todo task check', icon: <Icon.Check size={15} /> },
  { key: 'quote', label: 'Quote', hint: 'Capture a quotation', keywords: 'blockquote citation', icon: <span className="text-lg leading-none">”</span> },
  { key: 'code', label: 'Code block', hint: 'Monospace code', keywords: 'code pre snippet', icon: <span className="font-mono text-[12px]">{'{}'}</span> },
  { key: 'table', label: 'Table', hint: 'Insert a 3×3 table', keywords: 'grid table', icon: <Icon.Sheet size={15} /> },
  { key: 'hr', label: 'Divider', hint: 'A horizontal rule', keywords: 'divider hr line separator', icon: <span className="leading-none">—</span> },
  { key: 'image', label: 'Image', hint: 'Upload or embed an image', keywords: 'photo picture img', icon: <Icon.Image size={15} /> },
  { key: 'link', label: 'Link', hint: 'Insert a hyperlink', keywords: 'url href link', icon: <Icon.Link size={15} /> },
];

// ===========================================================================
// Root: switches between LIST and EDITOR
// ===========================================================================
export default function Documents() {
  const params = useParams();
  const [search] = useSearchParams();
  const accountId = useAuth(state => state.user?.id || 0);
  const path = search.get('path') || decodeId(params.id);

  if (path && BINARY_DOC_RE.test(path)) return <OfficeDocumentImport key={`${accountId}:${path}`} path={path} />;
  if (path) return <Editor key={`${accountId}:${path}`} path={path} />;
  // An id that doesn't decode to a path is a dead link, not a request for the list.
  if (params.id) return <BadDocumentLink />;
  return <DocsList />;
}

function BadDocumentLink() {
  const nav = useNavigate();
  return (
    <div role="alert">
      <EmptyState icon={<Icon.Warning size={28} />} title="Couldn't open this document" subtitle="The link is invalid or the file no longer exists."
        action={<button className="btn-primary" onClick={() => nav('/documents', { replace: true })}>Back to documents</button>} />
    </div>
  );
}

function OfficeDocumentImport({ path }: { path: string }) {
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const filename = path.split('/').pop() || 'Office document';
  const supported = OFFICE_DOC_RE.test(path);
  const convert = async () => {
    setBusy(true);
    try {
      const result = await api.docs.importExisting(path);
      toast('Editable Aerie copy created', 'success', result.warnings?.[1]);
      nav(`/documents?path=${encodeURIComponent(result.path)}`, { replace: true });
    } catch (error: any) {
      toast('Could not import document', 'error', officeErrorMessage(error, 'The Office file could not be converted safely.'));
      setBusy(false);
    }
  };
  return (
    <div className="animate-fade-in max-w-2xl">
      <PageHeader title="Import Office document" subtitle={filename} icon={<NavIcon.Doc size={26} />} />
      <div className="card p-5 space-y-4">
        <div className="flex items-start gap-3">
          <Icon.Info size={20} className="mt-0.5 shrink-0 text-brand-300" />
          <div>
            <h2 className="font-semibold text-white">Create an editable Aerie copy</h2>
            <p className="mt-1 text-sm text-slate-300">{supported
              ? `The original ${filename.toLowerCase().endsWith('.odt') ? 'OpenDocument' : 'Word'} file stays unchanged. Text, headings, lists, links and tables are imported; unsupported layout and embedded media may be simplified.`
              : 'This legacy format cannot be converted safely in Aerie. Convert it to .docx or .odt in an Office application, then import that file. Aerie will not open or overwrite this binary as text.'}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {supported && <button className="btn-primary" onClick={convert} disabled={busy}>{busy ? <Spinner size={16} /> : <Icon.Refresh size={16} />}Create editable copy</button>}
          <button className="btn-secondary" onClick={() => nav(`/files?path=${encodeURIComponent(path.split('/').slice(0, -1).join('/') || '/')}`)} disabled={busy}>Back to Files</button>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// LIST
// ===========================================================================
function DocsList() {
  const nav = useNavigate();
  const accountId = useAuth(state => state.user?.id || 0);
  const [docs, setDocs] = useState<DocMeta[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [offlineOnly, setOfflineOnly] = useState(false);
  const [offlineCopies, setOfflineCopies] = useState<Record<string, OfflineEditableCopy>>({});
  const [offlineBusy, setOfflineBusy] = useState<Set<string>>(new Set());
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);

  // rename / delete
  const [renameFor, setRenameFor] = useState<DocMeta | null>(null);
  const [renameName, setRenameName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [deleteFor, setDeleteFor] = useState<DocMeta | null>(null);

  // multi-select (tap Select, then tap documents, then Delete)
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const readOfflineCopies = React.useCallback(async () => {
    if (!accountId) { setOfflineCopies({}); return [] as OfflineEditableCopy[]; }
    const copies = await listOfflineEditables(accountId, 'document');
    setOfflineCopies(Object.fromEntries(copies.map(copy => [copy.path, copy])));
    return copies;
  }, [accountId]);

  const load = React.useCallback(async () => {
    setListError(null);
    try {
      const list = await api.docs.list();
      setDocs(list);
      setOfflineOnly(false);
      await readOfflineCopies().catch(() => []);
    } catch (error: any) {
      const copies = await readOfflineCopies().catch(() => [] as OfflineEditableCopy[]);
      if (copies.length) {
        setDocs(copies.map(copy => ({
          id: `offline:${copy.path}`,
          path: copy.path,
          title: copy.title,
          updatedAt: copy.locallyUpdatedAt || copy.serverUpdatedAt || copy.cachedAt,
          kind: 'document' as const,
        })));
        setOfflineOnly(true);
        setListError('The server is unavailable. Showing documents saved on this device.');
      } else {
        setDocs([]);
        setOfflineOnly(false);
        setListError(error?.message || 'The document service may be offline. No offline documents are available yet.');
      }
    }
  }, [readOfflineCopies]);

  const syncOfflineCopies = React.useCallback(async () => {
    if (!accountId) return;
    const copies = await listOfflineEditables(accountId, 'document').catch(() => [] as OfflineEditableCopy[]);
    const dirty = copies.filter(copy => copy.dirty);
    if (!dirty.length) return;
    const outcomes = await Promise.all(dirty.map(copy => syncOfflineEditable(
      accountId, 'document', copy.path,
      (savePath, content, revision) => api.files.saveContent(savePath, content, revision),
    )));
    if (outcomes.some(outcome => outcome.status === 'conflict')) {
      toast('An offline document needs review', 'warning', 'Open the marked document to choose between your draft and the server copy.');
    }
    await readOfflineCopies().catch(() => []);
  }, [accountId, readOfflineCopies]);

  useEffect(() => {
    void load().then(() => { if (navigator.onLine) void syncOfflineCopies(); });
    const online = () => { void syncOfflineCopies().then(load); };
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [load, syncOfflineCopies]);

  const openDoc = (p: string) => nav(`/documents?path=${encodeURIComponent(p)}`);

  function askRename(d: DocMeta) { setRenameFor(d); setRenameName(baseName(d.path)); }
  async function confirmRename() {
    if (!renameFor) return;
    const base = renameName.trim();
    if (!base) return;
    if (offlineCopies[renameFor.path]?.dirty) {
      toast('Sync this document before renaming it', 'warning', 'Its offline changes are still waiting to be saved.');
      return;
    }
    setRenaming(true);
    try {
      const newName = base.replace(DOC_EXT_RE, '') + (extOf(renameFor.path) || '.cbxdoc');
      const oldPath = renameFor.path;
      const result = await api.files.rename(oldPath, newName);
      const offlineMoved = !offlineCopies[oldPath] || !!await moveOfflineEditable(
        accountId, 'document', oldPath, result.path, baseName(result.path),
      ).catch(() => null);
      setRenameFor(null);
      toast('Document renamed', offlineMoved ? 'success' : 'warning', offlineMoved ? undefined : 'The browser could not update its offline copy. Re-pin the renamed document when local storage is available.');
      void load();
    } catch (e: any) {
      toast('Rename failed', 'error', e?.message);
    } finally {
      setRenaming(false);
    }
  }
  async function confirmDelete(d: DocMeta) {
    if (offlineCopies[d.path]?.dirty) {
      toast('This document has unsynced offline changes', 'warning', 'Open it and resolve or sync those changes before deleting it.');
      return;
    }
    try {
      await api.files.delete([d.path]);
      const offlineRemoved = !offlineCopies[d.path] || await removeOfflineEditable(accountId, 'document', d.path).catch(() => false);
      toast('Document deleted', offlineRemoved ? 'success' : 'warning', offlineRemoved ? undefined : 'The browser could not remove its offline copy.');
      setDocs((cur) => (cur ? cur.filter((x) => x.id !== d.id) : cur));
    } catch (e: any) {
      toast('Delete failed', 'error', e?.message);
    }
  }
  async function toggleOffline(d: DocMeta) {
    if (!accountId || offlineBusy.has(d.path)) return;
    setOfflineBusy(current => new Set(current).add(d.path));
    try {
      const existing = offlineCopies[d.path];
      if (existing) {
        await removeOfflineEditable(accountId, 'document', d.path);
        toast('Offline copy removed', 'success', 'The server document is unchanged.');
      } else {
        const source = await api.files.content(d.path);
        await pinOfflineEditable({
          accountId, kind: 'document', path: d.path, title: baseName(d.path), content: source.content ?? '',
          revision: source.revision, serverUpdatedAt: source.modifiedAt || d.updatedAt,
        });
        toast('Document available offline', 'success', 'You can open and edit it when this server cannot be reached.');
      }
      await readOfflineCopies();
    } catch (error: any) {
      toast(error?.message === 'offline_copy_dirty' ? 'Offline copy has unsynced changes' : 'Could not change offline availability',
        error?.message === 'offline_copy_dirty' ? 'warning' : 'error',
        error?.message === 'offline_copy_dirty' ? 'Open the document and sync or resolve it before removing the offline copy.' : error?.message);
    } finally {
      setOfflineBusy(current => { const next = new Set(current); next.delete(d.path); return next; });
    }
  }

  const docMenu = (d: DocMeta) => [
    { label: offlineCopies[d.path] ? 'Remove offline copy' : 'Make available offline', icon: offlineCopies[d.path] ? <Icon.Close size={15} /> : <Icon.Download size={15} />, onClick: () => void toggleOffline(d) },
    { label: 'Rename', icon: <Icon.Edit size={15} />, onClick: () => askRename(d) },
    { label: 'Select', icon: <Icon.Check size={15} />, onClick: () => { setSelecting(true); setSelected(new Set([d.path])); } },
    { label: 'Delete', icon: <Icon.Trash size={15} />, onClick: () => setDeleteFor(d), danger: true, divider: true },
  ];

  const toggleSelect = (p: string) => setSelected(prev => { const n = new Set(prev); if (n.has(p)) n.delete(p); else n.add(p); return n; });
  const exitSelecting = () => { setSelecting(false); setSelected(new Set()); };
  async function confirmBulkDelete() {
    const paths = [...selected];
    if (!paths.length || bulkDeleting) return;
    if (paths.some(path => offlineCopies[path]?.dirty)) {
      toast('Some selected documents have unsynced offline changes', 'warning', 'Open the marked documents and sync or resolve them before deleting.');
      return;
    }
    setBulkDeleting(true);
    try {
      await api.files.delete(paths);
      const offlineResults = await Promise.allSettled(paths.filter(path => offlineCopies[path]).map(path => removeOfflineEditable(accountId, 'document', path)));
      const offlineCleanupFailed = offlineResults.some(result => result.status === 'rejected');
      toast(paths.length === 1 ? 'Document moved to Trash' : `${paths.length} documents moved to Trash`, offlineCleanupFailed ? 'warning' : 'success',
        offlineCleanupFailed ? 'Some browser offline copies could not be removed.' : undefined);
      setDocs(cur => (cur ? cur.filter(d => !selected.has(d.path)) : cur));
      exitSelecting();
    } catch (e: any) {
      toast('Delete failed', 'error', e?.message);
      // A partial batch may have trashed some paths before failing — reload and
      // drop vanished paths from the selection so a retry only sends live ones.
      const fresh = await api.docs.list().catch(() => [] as DocMeta[]);
      setDocs(fresh);
      setSelected(prev => new Set(fresh.filter(d => prev.has(d.path)).map(d => d.path)));
    } finally {
      setBulkDeleting(false);
    }
  }

  async function newDoc() {
    setCreating(true);
    try {
      const stem = `Untitled ${localStamp()}`;
      const create = (name: string) => api.files.create(DOCS_DIR, `${name}.cbxdoc`, '');
      const res = await create(stem).catch((error: any) => {
        if (error?.status !== 409) throw error;
        return create(`${stem} (${new Date().getSeconds()}s)`);
      });
      openDoc(res.path);
    } catch (e: any) {
      toast('Could not create document', 'error', e?.message);
      setCreating(false);
    }
  }

  async function importOffice(file?: File) {
    if (!file) return;
    if (!OFFICE_DOC_RE.test(file.name)) {
      toast('Choose a Word or OpenDocument file', 'warning', 'Supported imports: .docx and .odt');
      return;
    }
    setImporting(true);
    try {
      const result = await api.docs.import(file);
      toast('Document imported', 'success', result.warnings?.[1]);
      openDoc(result.path);
    } catch (error: any) {
      toast('Import failed', 'error', officeErrorMessage(error, 'The Office file could not be converted safely.'));
    } finally {
      setImporting(false);
      if (importRef.current) importRef.current.value = '';
    }
  }

  const allSelected = !!docs && docs.length > 0 && selected.size === docs.length;
  const actions = selecting ? (
    <div className="flex items-center gap-2">
      <span className="text-sm muted whitespace-nowrap hidden md:inline">{selected.size} selected</span>
      <button className="btn-secondary" onClick={() => setSelected(allSelected ? new Set() : new Set((docs || []).map(d => d.path)))}>
        {allSelected ? 'Clear' : 'All'}
      </button>
      <button className="btn-danger" disabled={selected.size === 0 || bulkDeleting} aria-label={`Delete ${selected.size} selected`}
        onClick={() => setBulkDeleteOpen(true)}>
        {bulkDeleting ? <Spinner size={15} /> : <Icon.Trash size={15} />}{selected.size > 0 ? String(selected.size) : ''}
      </button>
      <button className="btn-ghost" onClick={exitSelecting}>Cancel</button>
    </div>
  ) : (
    <div className="flex items-center gap-2">
      <div className="hidden sm:flex items-center rounded-xl bg-ink-800 p-1">
        <button className={cx('icon-btn !w-8 !h-8', view === 'grid' && '!bg-white !text-ink-950')} onClick={() => setView('grid')} aria-label="Grid view" title="Grid view" aria-pressed={view === 'grid'}><Icon.Grid size={17} /></button>
        <button className={cx('icon-btn !w-8 !h-8', view === 'list' && '!bg-white !text-ink-950')} onClick={() => setView('list')} aria-label="List view" title="List view" aria-pressed={view === 'list'}><Icon.List size={17} /></button>
      </div>
      {!!docs?.length && (
        <button className="btn-secondary" onClick={() => setSelecting(true)} title="Select multiple">
          <Icon.Check size={16} /><span className="hidden sm:inline">Select</span>
        </button>
      )}
      <input ref={importRef} type="file" accept=".docx,.odt,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.oasis.opendocument.text"
        className="hidden" onChange={event => void importOffice(event.target.files?.[0])} />
      <button className="btn-secondary" onClick={() => importRef.current?.click()} disabled={importing || offlineOnly} aria-label="Import" title={offlineOnly ? 'Reconnect to import a document' : 'Import a Word or OpenDocument file'}>
        {importing ? <Spinner size={16} /> : <Icon.Upload size={16} />}<span className="hidden sm:inline">Import</span>
      </button>
      <button className="btn-primary" onClick={newDoc} disabled={creating || offlineOnly} aria-label="New document" title={offlineOnly ? 'Reconnect to create a document' : undefined}>
        {creating ? <Spinner size={16} /> : <Icon.Plus size={17} />}
        <span className="hidden sm:inline">New document</span>
      </button>
    </div>
  );

  if (!docs) return (
    <div className="animate-fade-in">
      <PageHeader title="Documents" subtitle="Write, edit and refine with AI" icon={<NavIcon.Doc size={26} />} actions={actions} />
      <PageLoader />
    </div>
  );

  if (!docs.length && listError && !offlineOnly) return (
    <div className="animate-fade-in">
      <PageHeader title="Documents" subtitle="Write, edit and refine with AI" icon={<NavIcon.Doc size={26} />} />
      <EmptyState icon={<Icon.Warning size={30} />} title="Couldn't load documents" subtitle={listError}
        action={<button className="btn-primary" onClick={() => void load()}><Icon.Refresh size={16} />Retry</button>} />
    </div>
  );

  return (
    <div className="animate-fade-in">
      <PageHeader title="Documents" subtitle="Write, edit and refine with AI" icon={<NavIcon.Doc size={26} />} actions={actions} />

      {offlineOnly && (
        <div role="status" className="mb-4 rounded-xl border border-accent-amber/25 bg-accent-amber/10 px-4 py-3 flex items-center gap-3">
          <Icon.Wifi size={17} className="text-accent-amber" />
          <p className="text-sm text-slate-200 flex-1">Offline — showing documents saved on this device. Edits will sync automatically after reconnecting.</p>
          <button className="btn-secondary !py-1.5" onClick={() => void load()}><Icon.Refresh size={14} />Retry</button>
        </div>
      )}

      {docs.length === 0 ? (
        <EmptyState
          icon={<Icon.Doc size={30} />}
          title="No documents yet"
          subtitle="Create your first document and start writing with AI assistance."
          action={<div className="flex flex-wrap justify-center gap-2"><button className="btn-primary" onClick={newDoc} disabled={creating}><Icon.Plus size={17} />New document</button><button className="btn-secondary" onClick={() => importRef.current?.click()} disabled={importing}>{importing ? <Spinner size={16} /> : <Icon.Upload size={16} />}Import .docx or .odt</button></div>}
        />
      ) : view === 'grid' ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
          {!selecting && (
            <button onClick={newDoc} disabled={creating || offlineOnly}
              className="card card-hover aspect-[3/4] flex flex-col items-center justify-center gap-3 text-slate-400 hover:text-white border-dashed !border-edge">
              <div className="w-11 h-11 rounded-xl grid place-items-center bg-brand-500/15 text-brand-400">
                {creating ? <Spinner size={18} /> : <Icon.Plus size={20} />}
              </div>
              <span className="text-sm font-medium">Blank document</span>
            </button>
          )}
          {docs.map(d => {
            const isSel = selected.has(d.path);
            const offline = offlineCopies[d.path];
            return (
            <div key={d.id} className="relative group">
              <button onClick={() => selecting ? toggleSelect(d.path) : openDoc(d.path)} aria-pressed={selecting ? isSel : undefined}
                className={cx('card card-hover aspect-[3/4] w-full flex flex-col overflow-hidden text-left', isSel && 'ring-2 ring-brand-500')}>
                <div className="flex-1 bg-ink-700 p-4 relative">
                  <div className="w-full h-full rounded-lg bg-ink-950/70 p-3 space-y-1.5 overflow-hidden">
                    <div className="h-2 rounded bg-white/10 w-4/5" />
                    <div className="h-1.5 rounded bg-white/[0.06] w-full" />
                    <div className="h-1.5 rounded bg-white/[0.06] w-11/12" />
                    <div className="h-1.5 rounded bg-white/[0.06] w-3/5" />
                    <div className="h-1.5 rounded bg-white/[0.06] w-full mt-3" />
                    <div className="h-1.5 rounded bg-white/[0.06] w-4/5" />
                  </div>
                  <div className="absolute top-3 left-3 w-7 h-7 rounded-lg bg-brand-500 grid place-items-center text-ink-950">
                    <Icon.Doc size={15} />
                  </div>
                  {offline && <span className={cx('absolute bottom-3 left-3 chip !py-0.5 !px-2 text-[10px]', offline.conflict ? '!text-accent-red' : offline.dirty ? '!text-accent-amber' : '!text-accent-green')}>
                    {offline.conflict ? 'Review changes' : offline.dirty ? 'Waiting to sync' : 'Offline'}
                  </span>}
                </div>
                <div className="px-3.5 py-3 border-t border-white/[0.05]">
                  <p className="text-sm font-medium text-white truncate">{baseName(d.path)}</p>
                  <p className="text-xs muted mt-0.5">{formatRelative(d.updatedAt)}</p>
                </div>
              </button>
              {selecting ? (
                <div className="absolute top-2.5 right-2.5 pointer-events-none">
                  <div className={cx('w-6 h-6 rounded-full grid place-items-center border transition-colors',
                    isSel ? 'bg-brand-500 border-brand-500 text-ink-950' : 'bg-ink-900 border-edge text-transparent')}>
                    <Icon.Check size={14} />
                  </div>
                </div>
              ) : (
                <div className="absolute top-2.5 right-2.5">
                  <Menu
                    trigger={<button className="icon-btn !w-8 !h-8 bg-ink-900" title="More" aria-label="Document actions"><Icon.More size={16} /></button>}
                    items={docMenu(d)}
                  />
                </div>
              )}
            </div>
            );
          })}
        </div>
      ) : (
        <div className="card !p-0 overflow-hidden">
          <div className="divide-y divide-white/[0.04]">
            {docs.map(d => {
              const isSel = selected.has(d.path);
              const offline = offlineCopies[d.path];
              return (
              <div key={d.id} className={cx('w-full flex items-center gap-3 px-4 py-3.5 hover:bg-white/[0.03] transition-colors', isSel && 'bg-brand-500/[0.08]')}>
                <button onClick={() => selecting ? toggleSelect(d.path) : openDoc(d.path)} aria-pressed={selecting ? isSel : undefined}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left">
                  {selecting && (
                    <div className={cx('w-5 h-5 rounded-md grid place-items-center border shrink-0 transition-colors',
                      isSel ? 'bg-brand-500 border-brand-500 text-ink-950' : 'border-edge text-transparent')}>
                      <Icon.Check size={13} />
                    </div>
                  )}
                  <div className="w-9 h-9 rounded-lg bg-brand-500/15 text-brand-400 grid place-items-center shrink-0"><Icon.Doc size={17} /></div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-white truncate">{baseName(d.path)}</p>
                    <p className="text-xs muted truncate">{d.path}</p>
                  </div>
                </button>
                {offline && <span className={cx('chip !py-0.5 !px-2 text-[10px] shrink-0', offline.conflict ? '!text-accent-red' : offline.dirty ? '!text-accent-amber' : '!text-accent-green')}>
                  {offline.conflict ? 'Review' : offline.dirty ? 'Waiting to sync' : 'Offline'}
                </span>}
                <span className="text-xs text-slate-500 shrink-0 hidden sm:block">{formatRelative(d.updatedAt)}</span>
                {!selecting && (
                  <Menu
                    trigger={<button className="icon-btn !w-8 !h-8 shrink-0" title="More" aria-label="Document actions"><Icon.More size={16} /></button>}
                    items={docMenu(d)}
                  />
                )}
              </div>
              );
            })}
          </div>
        </div>
      )}

      {/* rename */}
      <Modal open={!!renameFor} onClose={() => setRenameFor(null)} title="Rename document" size="sm"
        footer={<>
          <button className="btn-secondary" onClick={() => setRenameFor(null)}>Cancel</button>
          <button className="btn-primary" onClick={confirmRename} disabled={!renameName.trim() || renaming}>
            {renaming ? <Spinner size={15} /> : <Icon.Check size={15} />}Rename
          </button>
        </>}>
        <label className="text-xs muted block mb-1">Document name</label>
        <input className="input" autoFocus value={renameName} onChange={(e) => setRenameName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && renameName.trim()) confirmRename(); }} />
      </Modal>

      {/* delete */}
      <ConfirmModal open={!!deleteFor} onClose={() => setDeleteFor(null)}
        onConfirm={() => { if (deleteFor) confirmDelete(deleteFor); }}
        title="Delete document" danger confirmLabel="Delete"
        message={deleteFor ? `Delete “${baseName(deleteFor.path)}”? This moves it to Trash.` : ''} />

      {/* bulk delete */}
      <ConfirmModal open={bulkDeleteOpen} onClose={() => setBulkDeleteOpen(false)}
        onConfirm={confirmBulkDelete}
        title="Delete documents" danger confirmLabel="Delete"
        message={`Delete ${selected.size} ${selected.size === 1 ? 'document' : 'documents'}? They move to Trash and can be restored from Files → Trash.`} />
    </div>
  );
}

// ===========================================================================
// Toolbar popover (custom, preserves selection)
// ===========================================================================
function Pop({ trigger, title, active, onOpen, align = 'left', panelClass = '', children }:
  { trigger: React.ReactNode; title: string; active?: boolean; onOpen?: () => void; align?: 'left' | 'right'; panelClass?: string; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);
  return (
    <div className="relative shrink-0" ref={ref}>
      <button type="button" title={title}
        onMouseDown={(e) => { e.preventDefault(); onOpen && onOpen(); }}
        onClick={() => setOpen(o => !o)}
        className={cx('h-9 min-w-9 px-2 rounded-lg flex items-center justify-center gap-1 text-slate-300 hover:bg-white/[0.07] hover:text-white transition-colors', active && tbOn)}>
        {trigger}
      </button>
      {open && (
        <div onMouseDown={(e) => e.preventDefault()}
          className={cx('absolute z-50 top-full mt-1.5 glass-strong rounded-xl shadow-float p-1.5 animate-scale-in', align === 'right' ? 'right-0 origin-top-right' : 'left-0 origin-top-left', panelClass)}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// EDITOR
// ===========================================================================
type SaveState = 'idle' | 'saving' | 'saved' | 'offline' | 'error';

const NESTED_BLOCK_RE = /^(P|DIV|UL|OL|TABLE|BLOCKQUOTE|PRE|HR|H[1-6])$/;
/** Chrome makes a list inside its paragraph, and HTML inserted there falls apart
 * (a table loses its rows). Puts such blocks at the cursor beside each other. */
export function unwrapNestedBlocks(editor: HTMLElement): void {
  const sel = window.getSelection();
  if (!sel?.rangeCount) return;
  const { startContainer, startOffset, endContainer, endOffset } = sel.getRangeAt(0);
  let outer: HTMLElement | null = null;
  for (let n: Node | null = startContainer; n && n !== editor; n = n.parentNode) {
    if (n.nodeName === 'P' && Array.from(n.childNodes).some((c) => NESTED_BLOCK_RE.test(c.nodeName))) outer = n as HTMLElement;
  }
  if (!outer || startContainer === outer || endContainer === outer) return;
  let line: HTMLElement | null = null;
  for (const child of Array.from(outer.childNodes)) {
    if (NESTED_BLOCK_RE.test(child.nodeName)) { line = null; outer.before(child); continue; }
    if (!line) { line = outer.cloneNode(false) as HTMLElement; outer.before(line); }
    line.appendChild(child);
  }
  outer.remove();
  sel.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
}

/** Chrome joins a new list to the one above or below it. Moves the items that were
 * ordinary bullets (`before`: item, was it in a checklist) back to lists of their own. */
export function splitFromJoinedList(ul: HTMLElement, before: Map<Element, boolean>): void {
  const items = Array.from(ul.children);
  const first = items.findIndex((li) => !before.has(li));
  if (first < 0) return;
  let last = items.length - 1;
  while (before.has(items[last])) last--;
  const move = (group: Element[], place: 'before' | 'after') => {
    if (!group.length || group.some((li) => before.get(li))) return;
    const list = document.createElement('ul');
    list.append(...group);
    ul[place](list);
  };
  move(items.slice(0, first), 'before');
  move(items.slice(last + 1), 'after');
}

/** Waits until a closed dialog has taken its own history entry back, so that a
 * `replace` after it changes the page's address and not the dialog's entry. */
function dialogEntryGone(): Promise<void> {
  if (!onBackLayerEntry()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { window.removeEventListener('popstate', done); clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, 400);
    window.addEventListener('popstate', done);
  });
}

function Editor({ path }: { path: string }): React.ReactElement {
  const nav = useNavigate();
  const accountId = useAuth(state => state.user?.id || 0);
  const aiMode = useAuth(state => state.user?.aiMode);
  const [editorSearch] = useSearchParams();
  const markdown = isMarkdownPath(path);

  // Prior paths this doc was renamed from, threaded through the URL. The backend
  // keys version history by path and does not re-key it on rename, so a rename
  // would otherwise orphan the entire history. We carry the old path(s) forward
  // so version history stays visible after renaming (restore is keyed by version
  // id, so restoring an older-path version onto the current file works).
  const prevPaths = useMemo(() => {
    const raw = editorSearch.get('prev');
    if (!raw) return [] as string[];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && !!x) : [];
    } catch { return []; }
  }, [editorSearch]);

  const rootRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const saveFailureShownRef = useRef(false);
  const retrySaveRef = useRef(false);
  const unconfirmedRef = useRef<string[]>([]);
  const htmlRef = useRef('');
  const seededHtmlRef = useRef('');
  const revisionRef = useRef<string | undefined>(undefined);
  const savedRange = useRef<Range | null>(null);
  const seeded = useRef(false);
  const pendingRef = useRef(false);
  const editGenerationRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const saveRequestedRef = useRef(false);
  const saveWaitersRef = useRef<Array<() => void>>([]);
  const conflictRef = useRef(false);
  const pinnedRef = useRef(false);
  const mountedRef = useRef(true);
  const recRef = useRef<Recorder | null>(null);
  const slashBlockRef = useRef<HTMLElement | null>(null);
  const aiSel = useRef<{ range: Range | null; hasSel: boolean }>({ range: null, hasSel: false });

  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [openFailed, setOpenFailed] = useState<null | { draftKept: boolean; tooLarge: boolean }>(null);
  const [openAttempt, setOpenAttempt] = useState(0);
  const [keyboardHeight, setKeyboardHeight] = useState<number | null>(null);
  const [docHtml, setDocHtml] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [lastSaved, setLastSaved] = useState<Date | null>(null);
  const [recovery, setRecovery] = useState<RecoveryDraft | null>(null);
  const [recoveryStored, setRecoveryStored] = useState(true);
  const [recoveryStorageAvailable, setRecoveryStorageAvailable] = useState(true);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [resolvingRecovery, setResolvingRecovery] = useState(false);
  const [offlineCopy, setOfflineCopy] = useState<OfflineEditableCopy | null>(null);
  const [offlineMode, setOfflineMode] = useState(false);
  const [offlineBusy, setOfflineBusy] = useState(false);
  const [words, setWords] = useState(0);
  const [chars, setChars] = useState(0);
  const [isEmpty, setIsEmpty] = useState(true);
  const [serif, setSerif] = useState(true);
  const [activeFmt, setActiveFmt] = useState<Set<string>>(new Set());
  const [blockTag, setBlockTag] = useState('');

  // AI
  const [panelOpen, setPanelOpen] = useState(true);
  const [mobileAi, setMobileAi] = useState(false);
  const [aiAvailable, setAiAvailable] = useState<boolean | null>(null);
  const [translationPrefs, setTranslationPrefs] = useState<TranslationPreferences | null>(null);
  const [translationCaps, setTranslationCaps] = useState<TranslationCapabilities | null>(null);
  const [aiBusy, setAiBusy] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<{ action: AiAction; text: string } | null>(null);

  // voice
  const [micAvailable, setMicAvailable] = useState<boolean | null>(null);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);

  // find & replace
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [findCase, setFindCase] = useState(false);
  const [findCount, setFindCount] = useState(0);

  // slash quick-insert menu
  const [slash, setSlash] = useState<{ open: boolean; query: string; x: number; y: number; index: number }>({ open: false, query: '', x: 0, y: 0, index: 0 });

  // versions
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<any[] | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restoreAsk, setRestoreAsk] = useState<any | null>(null);

  // modals
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkText, setLinkText] = useState('');
  const [imageOpen, setImageOpen] = useState(false);
  const [imageUrl, setImageUrl] = useState('');
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // rename / delete
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameName, setRenameName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const storeRecovery = React.useCallback(async (content: string, revision = revisionRef.current) => {
    if (!accountId) return null;
    try {
      const saved = await saveRecoveryDraft({ accountId, kind: 'document', path, content, revision });
      if (mountedRef.current) setRecoveryStorageAvailable(true);
      return saved;
    } catch {
      if (mountedRef.current) setRecoveryStorageAvailable(false);
      return null;
    }
  }, [accountId, path]);

  const clearRecoveryIfCurrent = React.useCallback(async (content: string) => {
    if (!accountId) return false;
    try {
      const cleared = await clearRecoveryDraftIfContent(accountId, 'document', path, content);
      if (mountedRef.current) setRecoveryStorageAvailable(true);
      return cleared;
    } catch {
      if (mountedRef.current) setRecoveryStorageAvailable(false);
      return false;
    }
  }, [accountId, path]);

  const storePinnedEdit = React.useCallback(async (content: string, revision = revisionRef.current) => {
    if (!accountId || !pinnedRef.current) return null;
    try {
      const copy = await markOfflineEditableDirty({
        accountId, kind: 'document', path, title: baseName(path), content, revision,
      });
      if (mountedRef.current && copy) setOfflineCopy(copy);
      return copy;
    } catch {
      return null;
    }
  }, [accountId, path]);

  // ---- load ----
  useEffect(() => {
    let alive = true;
    (async () => {
      let draft: RecoveryDraft | null = null;
      let pinned: OfflineEditableCopy | null = null;
      if (accountId) {
        const [draftResult, pinnedResult] = await Promise.allSettled([
          loadRecoveryDraft(accountId, 'document', path),
          getOfflineEditable(accountId, 'document', path),
        ]);
        if (draftResult.status === 'fulfilled') draft = draftResult.value;
        if (pinnedResult.status === 'fulfilled') pinned = pinnedResult.value;
        if (alive) setRecoveryStorageAvailable(draftResult.status === 'fulfilled');
      }
      if (!alive) return;
      pinnedRef.current = !!pinned;
      setOfflineCopy(pinned);

      const pinnedDraft: RecoveryDraft | null = pinned?.dirty ? {
        accountId, kind: 'document', path, content: pinned.content, revision: pinned.revision,
        savedAt: pinned.locallyUpdatedAt || pinned.cachedAt,
      } : null;
      const candidate = !draft ? pinnedDraft : !pinnedDraft ? draft
        : new Date(draft.savedAt).getTime() >= new Date(pinnedDraft.savedAt).getTime() ? draft : pinnedDraft;
      try {
        const r = await api.files.content(path);
        if (!alive) return;
        const serverRaw = r.content ?? '';
        let raw = serverRaw;
        revisionRef.current = r.revision;
        setOfflineMode(false);
        if (candidate?.content === serverRaw) {
          if (draft) await clearRecoveryIfCurrent(serverRaw);
          if (pinned?.dirty) {
            const settled = await resolveOfflineEditableChoice({
              accountId, kind: 'document', path, expectedLocalContent: pinned.content,
              chosenContent: serverRaw, newRevision: r.revision, serverUpdatedAt: r.modifiedAt,
            }).catch(() => null);
            if (alive && settled) setOfflineCopy(settled);
          }
        } else if (candidate) {
          if (candidate.revision === r.revision && !pinned?.conflict) {
            // The server is still at the exact revision this local edit used.
            // Resume it directly and let the conditional autosave retry.
            raw = candidate.content;
            pendingRef.current = true;
            setSaveState('saving');
            if (pinned && pinned.content !== candidate.content) await storePinnedEdit(candidate.content, candidate.revision);
          } else {
            conflictRef.current = true;
            setRecoveryStored(true);
            setRecovery(candidate);
            if (pinned) await markOfflineEditableConflict(accountId, 'document', path, {
              content: pinned.content, revision: pinned.revision,
            }).catch(() => null);
          }
        } else if (pinned) {
          const refreshed = await refreshOfflineEditable({
            accountId, kind: 'document', path, title: baseName(path), content: serverRaw,
            revision: r.revision, serverUpdatedAt: r.modifiedAt,
          }).catch(() => null);
          if (alive && refreshed) setOfflineCopy(refreshed);
        }
        if (!alive) return;
        setDocHtml(toEditorHtml(path, raw));
        setNotFound(false);
        setLoading(false);
      } catch (error: any) {
        if (!alive) return;
        if (pinned) {
          const raw = candidate?.content ?? pinned.content;
          revisionRef.current = candidate?.revision || pinned.revision;
          pendingRef.current = !!candidate;
          setDocHtml(toEditorHtml(path, raw));
          setOfflineMode(true);
          setSaveState(candidate ? 'offline' : 'saved');
          setNotFound(false);
          setLoading(false);
        } else {
          if (error?.status === 404) setNotFound(true);
          else setOpenFailed({ draftKept: !!candidate, tooLarge: error?.status === 413 });
          setLoading(false);
        }
      }
    })();
    api.ai.status().then((s) => alive && setAiAvailable(!!s.available)).catch(() => alive && setAiAvailable(false));
    api.settings.get().then((settings) => {
      if (!alive) return;
      setTranslationPrefs(settings.preferences?.translation || null);
      setTranslationCaps(settings.translationCapabilities);
    }).catch(() => {});
    api.ai.transcribeStatus().then((s) => alive && setMicAvailable(!!s.available)).catch(() => alive && setMicAvailable(false));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, accountId, openAttempt, clearRecoveryIfCurrent, storePinnedEdit]);

  // one-time editing config
  useEffect(() => {
    try { document.execCommand('styleWithCSS', false, 'true' as any); } catch { /* */ }
    try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* */ }
  }, []);

  // seed the contentEditable once the node & content are ready
  useEffect(() => {
    if (loading || seeded.current || !editorRef.current) return;
    editorRef.current.innerHTML = docHtml;
    htmlRef.current = docHtml;
    seededHtmlRef.current = editorRef.current.innerHTML;
    seeded.current = true;
    recount();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, docHtml]);

  // flush unsaved edits on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recRef.current?.cancel();
      recRef.current = null;
      if (pendingRef.current) {
        const payload = toFileContent(path, htmlRef.current);
        if (accountId) void saveRecoveryDraft({ accountId, kind: 'document', path, content: payload, revision: revisionRef.current }).catch(() => {});
        if (pinnedRef.current) void markOfflineEditableDirty({
          accountId, kind: 'document', path, title: baseName(path), content: payload, revision: revisionRef.current,
        }).catch(() => {});
        if (saveInFlightRef.current) {
          saveRequestedRef.current = true;
        } else {
          api.files.saveContent(path, payload, revisionRef.current)
            .then(() => accountId
              ? clearRecoveryDraftIfContent(accountId, 'document', path, payload).catch(() => false)
              : undefined)
            .catch(() => { /* the durable recovery draft remains available */ });
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, accountId]);

  // If durable browser storage has failed, do not imply that closing the tab is
  // safe while the server still has unsaved changes.
  useEffect(() => {
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!pendingRef.current || recoveryStorageAvailable) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [recoveryStorageAvailable]);

  // ---- autosave ----
  const runSave = React.useCallback(async () => {
    if (!mountedRef.current || conflictRef.current || !pendingRef.current) return;
    if (saveInFlightRef.current) {
      saveRequestedRef.current = true;
      await new Promise<void>(resolve => saveWaitersRef.current.push(resolve));
      return;
    }
    saveInFlightRef.current = true;
    try {
      do {
        saveRequestedRef.current = false;
        const generation = editGenerationRef.current;
        const payload = toFileContent(path, htmlRef.current);
        const baseRevision = revisionRef.current;
        try {
          const result = await api.files.saveContent(path, payload, baseRevision);
          revisionRef.current = result.revision;
          saveFailureShownRef.current = false;
          unconfirmedRef.current = [];
          setOfflineMode(false);
          if (accountId && pinnedRef.current && baseRevision) {
            const committed = await commitOfflineEditableSync({
              accountId, kind: 'document', path, expectedContent: payload,
              expectedRevision: baseRevision, newRevision: result.revision,
            }).catch(() => null);
            if (mountedRef.current && committed) setOfflineCopy(committed);
          }
          if (generation === editGenerationRef.current) {
            if (accountId) await clearRecoveryIfCurrent(payload);
            // An edit may have arrived while IndexedDB was committing the
            // cleanup. Recheck before claiming everything is saved.
            if (generation === editGenerationRef.current) {
              pendingRef.current = false;
              if (mountedRef.current) {
                setSaveState('saved');
                setLastSaved(new Date());
              }
            } else {
              saveRequestedRef.current = true;
            }
          } else {
            saveRequestedRef.current = true;
          }
        } catch (e: any) {
          if (e?.message === 'revision_conflict' && unconfirmedRef.current.length) {
            // An earlier save may have arrived while its answer got lost. Then the
            // "other" version is our own text, and there is nothing to choose.
            const current = await api.files.content(path).catch(() => null);
            if (current && current.revision !== baseRevision && unconfirmedRef.current.includes(current.content ?? '')) {
              revisionRef.current = current.revision;
              unconfirmedRef.current = [];
              saveRequestedRef.current = true;
              continue;
            }
          }
          if (mountedRef.current) setSaveState('error');
          if (e?.message === 'revision_conflict') {
            conflictRef.current = true;
            // Typing may have continued while this save was under way.
            const draft = toFileContent(path, htmlRef.current);
            if (accountId && pinnedRef.current) {
              const conflicted = baseRevision
                ? await markOfflineEditableConflict(accountId, 'document', path, { content: draft, revision: baseRevision }).catch(() => null)
                : null;
              if (mountedRef.current && conflicted) setOfflineCopy(conflicted);
            }
            const fallback: RecoveryDraft | null = accountId ? {
              accountId, kind: 'document', path, content: draft,
              revision: revisionRef.current, savedAt: new Date().toISOString(),
            } : null;
            const stored = await storeRecovery(draft, revisionRef.current);
            if (mountedRef.current && (stored || fallback)) {
              setRecoveryStored(!!stored);
              setRecovery(stored || fallback);
            }
            if (mountedRef.current) {
              toast('This document changed on another device', 'error',
                stored
                  ? 'Your draft is stored safely. Choose which copy to keep or download it.'
                  : 'Recovery storage is unavailable. Keep this page open and download your draft now.');
            }
          } else if (mountedRef.current) {
            const temporary = !e?.status || e.status >= 500 || e.status === 429;
            retrySaveRef.current = temporary;
            if (temporary && !unconfirmedRef.current.includes(payload)) unconfirmedRef.current = [...unconfirmedRef.current.slice(-9), payload];
            if (pinnedRef.current) {
              setOfflineMode(true);
              setSaveState('offline');
            } else if (!saveFailureShownRef.current) {
              saveFailureShownRef.current = true;
              const stored = await storeRecovery(toFileContent(path, htmlRef.current));
              toast('Not saved yet', 'error', !temporary ? e?.message
                : stored ? 'Your text is kept on this device. Aerie keeps trying to save it.'
                  : 'Keep this page open. Aerie keeps trying to save your text.');
            }
          }
          break;
        }
      } while (saveRequestedRef.current && !conflictRef.current);
    } finally {
      saveInFlightRef.current = false;
      saveWaitersRef.current.splice(0).forEach(resolve => resolve());
    }
  }, [accountId, path, clearRecoveryIfCurrent, storeRecovery]);

  const persist = useMemo(() => debounce(() => { void runSave(); }, 1000), [runSave]);

  useEffect(() => {
    if (loading) return;
    const retry = () => {
      setOfflineMode(false);
      if (pendingRef.current && !conflictRef.current) {
        setSaveState('saving');
        void runSave();
      }
    };
    const wentOffline = () => { if (pinnedRef.current) setOfflineMode(true); };
    window.addEventListener('online', retry);
    window.addEventListener('offline', wentOffline);
    if (!offlineMode && navigator.onLine && pendingRef.current && !conflictRef.current) void runSave();
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('offline', wentOffline);
    };
  }, [loading, offlineMode, runSave]);

  // A short server or wifi failure fires no "online" event, so keep trying.
  useEffect(() => {
    if (saveState !== 'error' && saveState !== 'offline') return;
    const timer = window.setInterval(() => { if (retrySaveRef.current) void runSave(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [saveState, runSave]);

  // Phones may stop a page in the background: save when it is left, not a second later.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') void runSave(); };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [runSave]);

  // The phone keyboard lies over the page. Fit the editor in the part that stays
  // visible, so the toolbar and the line being typed can both be seen.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (loading || !viewport) return;
    const fit = () => {
      const root = rootRef.current;
      const open = !!root && viewport.scale < 1.05 && window.innerHeight - viewport.height > 120
        && !!editorRef.current?.contains(document.activeElement);
      setKeyboardHeight(open ? Math.max(200, Math.round(viewport.height - Math.max(0, root!.getBoundingClientRect().top))) : null);
    };
    viewport.addEventListener('resize', fit);
    return () => viewport.removeEventListener('resize', fit);
  }, [loading]);
  useEffect(() => {
    if (keyboardHeight === null) return;
    const anchor = window.getSelection()?.anchorNode;
    const element = anchor instanceof HTMLElement ? anchor : anchor?.parentElement;
    if (element && element !== editorRef.current && editorRef.current?.contains(element)) element.scrollIntoView?.({ block: 'nearest' });
  }, [keyboardHeight]);

  function recount() {
    const el = editorRef.current;
    if (!el) return;
    const text = (el.innerText || '').trim();
    setWords(text ? text.split(/\s+/).length : 0);
    setChars((el.innerText || '').length);
    setIsEmpty(!text && !el.querySelector('img,table,hr,li'));
  }

  function onInput() {
    const el = editorRef.current;
    if (!el) return;
    htmlRef.current = el.innerHTML;
    pendingRef.current = true;
    editGenerationRef.current++;
    if (accountId) {
      const payload = toFileContent(path, htmlRef.current);
      void storeRecovery(payload);
      if (pinnedRef.current) void storePinnedEdit(payload);
    }
    recount();
    setSaveState('saving');
    persist();
    checkSlash();
  }

  // ---- slash quick-insert ----
  function currentBlockEl(node: Node | null): HTMLElement | null {
    let n = node;
    while (n && n !== editorRef.current) {
      if (n.nodeType === 1 && /^(P|DIV|H[1-6]|LI|BLOCKQUOTE|PRE)$/.test((n as HTMLElement).tagName)) return n as HTMLElement;
      n = n.parentNode;
    }
    return null;
  }
  function closeSlash() { setSlash((s) => (s.open ? { ...s, open: false, query: '', index: 0 } : s)); }
  function checkSlash() {
    const s = window.getSelection();
    if (!s || !s.rangeCount || !s.isCollapsed || !s.anchorNode || !editorRef.current?.contains(s.anchorNode)) { closeSlash(); return; }
    const blk = currentBlockEl(s.anchorNode);
    // On the very first/blank line the "/" lands in a bare text node directly
    // under the editor (no P/DIV wrapper yet), so currentBlockEl() is null.
    // Fall back to the anchor node's own text so "/" still opens the menu.
    const anchor = s.anchorNode;
    const btxt = blk
      ? (blk.textContent || '')
      : (anchor.nodeType === 3 ? (anchor.textContent || '') : (editorRef.current.textContent || ''));
    const m = /^\/([\w-]*)$/.exec(btxt);
    if (!m) { closeSlash(); return; }
    slashBlockRef.current = blk;
    let rect: DOMRect | null = null;
    try { const r = s.getRangeAt(0).cloneRange(); rect = r.getBoundingClientRect(); } catch { /* */ }
    if (!rect || (!rect.width && !rect.height)) rect = (blk || editorRef.current)?.getBoundingClientRect() || null;
    const x = rect ? rect.left : 120;
    const y = rect ? rect.bottom : 200;
    setSlash({ open: true, query: m[1], x, y, index: 0 });
  }
  function filteredSlash(): SlashItem[] {
    const q = slash.query.toLowerCase();
    if (!q) return SLASH_ITEMS;
    return SLASH_ITEMS.filter((i) => i.label.toLowerCase().includes(q) || i.keywords.includes(q) || i.key.startsWith(q));
  }
  function runSlash(key: string) {
    const blk = slashBlockRef.current;
    closeSlash();
    const el = editorRef.current; if (!el) return;
    el.focus();
    if (blk) {
      blk.innerHTML = '<br>';
      const r = document.createRange(); r.selectNodeContents(blk); r.collapse(true);
      const s = window.getSelection(); s?.removeAllRanges(); s?.addRange(r);
    } else if (/^\/[\w-]*$/.test((el.textContent || '').trim())) {
      // blank/first line: the "/" is a bare text node with no block wrapper.
      // Reset to a single empty paragraph so formatBlock/list commands have a
      // block to target (only fires when the whole doc is just the "/" command).
      el.innerHTML = '<p><br></p>';
      const blank = el.firstChild as HTMLElement;
      const r = document.createRange(); r.selectNodeContents(blank); r.collapse(true);
      const s = window.getSelection(); s?.removeAllRanges(); s?.addRange(r);
    }
    switch (key) {
      case 'h1': document.execCommand('formatBlock', false, 'H1'); break;
      case 'h2': document.execCommand('formatBlock', false, 'H2'); break;
      case 'h3': document.execCommand('formatBlock', false, 'H3'); break;
      case 'ul': document.execCommand('insertUnorderedList'); break;
      case 'ol': document.execCommand('insertOrderedList'); break;
      case 'task': toggleChecklist(); return;
      case 'quote': document.execCommand('formatBlock', false, 'BLOCKQUOTE'); break;
      case 'code': document.execCommand('formatBlock', false, 'PRE'); break;
      case 'hr': document.execCommand('insertHorizontalRule'); break;
      case 'table': insertTable(3, 3); return;
      case 'image': openImage(); return;
      case 'link': openLink(); return;
    }
    onInput();
  }

  // ---- find & replace ----
  function countMatches(term: string, cs: boolean): number {
    const el = editorRef.current;
    if (!el || !term) return 0;
    const hay = cs ? (el.innerText || '') : (el.innerText || '').toLowerCase();
    const needle = cs ? term : term.toLowerCase();
    let i = 0, c = 0;
    while (needle && (i = hay.indexOf(needle, i)) !== -1) { c++; i += needle.length; }
    return c;
  }
  function findNext() {
    if (!findText) return;
    editorRef.current?.focus();
    const found = (window as any).find ? (window as any).find(findText, findCase, false, true, false, false, false) : false;
    if (!found) toast('No more matches', 'info');
  }
  function replaceAll() {
    const el = editorRef.current;
    if (!el || !findText) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let n: Node | null;
    while ((n = walker.nextNode())) nodes.push(n as Text);
    const rx = new RegExp(findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), findCase ? 'g' : 'gi');
    let total = 0;
    nodes.forEach((node) => {
      const txt = node.textContent || '';
      rx.lastIndex = 0;
      if (rx.test(txt)) {
        rx.lastIndex = 0;
        node.textContent = txt.replace(rx, () => { total++; return replaceText; });
      }
    });
    if (total) { onInput(); toast(`Replaced ${total} ${total === 1 ? 'match' : 'matches'}`, 'success'); }
    else toast('No matches found', 'info');
    setFindCount(countMatches(findText, findCase));
  }

  function installDocumentContent(raw: string) {
    const html = toEditorHtml(path, raw);
    if (editorRef.current) editorRef.current.innerHTML = html;
    htmlRef.current = html;
    seededHtmlRef.current = editorRef.current?.innerHTML ?? html;
    setDocHtml(html);
    pendingRef.current = false;
    editGenerationRef.current++;
    recount();
  }

  async function resolveRecovery(choice: 'mine' | 'server') {
    if (!recovery || !accountId) return;
    setResolvingRecovery(true);
    setRecoveryError(null);
    try {
      const latest = await api.files.content(path);
      if (choice === 'mine') {
        const result = await api.files.saveContent(path, recovery.content, latest.revision);
        revisionRef.current = result.revision;
        if (pinnedRef.current) {
          const settled = await resolveOfflineEditableChoice({
            accountId, kind: 'document', path, expectedLocalContent: recovery.content,
            chosenContent: recovery.content, newRevision: result.revision,
          }).catch(() => null);
          if (settled) setOfflineCopy(settled);
        }
        installDocumentContent(recovery.content);
        setLastSaved(new Date());
        toast('Your recovered draft is now the current version', 'success');
      } else {
        revisionRef.current = latest.revision;
        if (pinnedRef.current) {
          const settled = await resolveOfflineEditableChoice({
            accountId, kind: 'document', path, expectedLocalContent: recovery.content,
            chosenContent: latest.content ?? '', newRevision: latest.revision, serverUpdatedAt: latest.modifiedAt,
          }).catch(() => null);
          if (settled) setOfflineCopy(settled);
        }
        installDocumentContent(latest.content ?? '');
        toast('Using the server version', 'info');
      }
      await clearRecoveryIfCurrent(recovery.content);
      conflictRef.current = false;
      setOfflineMode(false);
      setRecovery(null);
      setSaveState('saved');
    } catch (e: any) {
      setRecoveryError('The conflict was not resolved. Your draft is still available; retry or download it before leaving.');
      toast('Could not resolve the document conflict', 'error', e?.message);
    } finally {
      setResolvingRecovery(false);
    }
  }

  async function saveNow(quiet = false) {
    const el = editorRef.current;
    const changed = !!el && el.innerHTML !== seededHtmlRef.current && el.innerHTML !== htmlRef.current;
    if (el) htmlRef.current = el.innerHTML;
    if (conflictRef.current) {
      toast('Resolve the saved-draft conflict first', 'warning');
      return;
    }
    if (!pendingRef.current && !saveInFlightRef.current && !changed) {
      setSaveState('saved');
      if (!quiet) toast('Document saved', 'success');
      return;
    }
    saveFailureShownRef.current = false;
    pendingRef.current = true;
    editGenerationRef.current++;
    if (accountId) {
      const payload = toFileContent(path, htmlRef.current);
      await storeRecovery(payload);
    }
    setSaveState('saving');
    await runSave();
    if (!quiet && !pendingRef.current && !conflictRef.current) toast('Document saved', 'success');
  }

  async function toggleEditorOffline() {
    if (!accountId || offlineBusy) return;
    setOfflineBusy(true);
    try {
      if (pinnedRef.current) {
        await removeOfflineEditable(accountId, 'document', path);
        pinnedRef.current = false;
        setOfflineCopy(null);
        setOfflineMode(false);
        toast('Offline copy removed', 'success', 'The server document is unchanged.');
        return;
      }
      await saveNow(true);
      if (pendingRef.current || conflictRef.current || !revisionRef.current) {
        toast('Save the document before making it available offline', 'warning');
        return;
      }
      const content = toFileContent(path, htmlRef.current);
      const copy = await pinOfflineEditable({
        accountId, kind: 'document', path, title: baseName(path), content,
        revision: revisionRef.current, serverUpdatedAt: new Date().toISOString(),
      });
      pinnedRef.current = true;
      setOfflineCopy(copy);
      toast('Document available offline', 'success', 'This browser will keep a private copy for this account.');
    } catch (error: any) {
      toast(error?.message === 'offline_copy_dirty' ? 'Offline copy has unsynced changes' : 'Could not change offline availability',
        error?.message === 'offline_copy_dirty' ? 'warning' : 'error',
        error?.message === 'offline_copy_dirty' ? 'Reconnect and sync or resolve the draft before removing it.' : error?.message);
    } finally {
      setOfflineBusy(false);
    }
  }

  async function exportAs(format: 'docx' | 'odt') {
    await saveNow(true);
    if (pendingRef.current || conflictRef.current) {
      toast('Save the document before exporting', 'warning', 'Your current edits were not safely saved yet.');
      return;
    }
    try {
      const url = URL.createObjectURL(await api.docs.export(path, format));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${baseName(path)}.${format}`;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      toast('Document exported', 'success', 'Text and document structure are included; page layout and embedded media may differ from the Aerie editor.');
    } catch (error) {
      toast('Export failed', 'error', officeErrorMessage(error, 'The document could not be exported.'));
    }
  }

  // Cmd/Ctrl+S
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveNow(); }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); setFindText((t) => t); setFindOpen(true); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, markdown]);

  // active-format tracking
  useEffect(() => {
    const h = () => {
      const el = editorRef.current;
      if (!el) return;
      const s = window.getSelection();
      if (!s || !s.anchorNode || !el.contains(s.anchorNode)) return;
      const fmt = new Set<string>();
      ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList', 'justifyCenter', 'justifyRight'].forEach((c) => {
        try { if (document.queryCommandState(c)) fmt.add(c); } catch { /* */ }
      });
      let n: Node | null = s.anchorNode; let block = '';
      while (n && n !== el) {
        if (n.nodeType === 1) {
          const tg = (n as HTMLElement).tagName;
          if (/^(H1|H2|H3|H4|H5|H6|BLOCKQUOTE|PRE|P)$/.test(tg)) { block = tg; break; }
          if ((n as HTMLElement).classList?.contains('cbx-tasklist')) fmt.add('task');
        }
        n = n.parentNode;
      }
      setActiveFmt(fmt); setBlockTag(block);
    };
    document.addEventListener('selectionchange', h);
    return () => document.removeEventListener('selectionchange', h);
  }, []);

  // ---- selection utils ----
  function saveSel() {
    const s = window.getSelection();
    if (s && s.rangeCount && editorRef.current?.contains(s.anchorNode)) savedRange.current = s.getRangeAt(0).cloneRange();
  }
  function restoreSel() {
    const el = editorRef.current; if (!el) return;
    el.focus();
    const r = savedRange.current;
    if (r && el.contains(r.commonAncestorContainer)) {
      const s = window.getSelection();
      s?.removeAllRanges(); s?.addRange(r);
    }
  }
  function exec(cmd: string, val?: string) {
    editorRef.current?.focus();
    try { document.execCommand(cmd, false, val); } catch { /* */ }
    onInput();
  }
  function insertHtmlAtCursor(html: string) {
    restoreSel();
    if (editorRef.current) unwrapNestedBlocks(editorRef.current);
    try { document.execCommand('insertHTML', false, html); } catch { /* */ }
    onInput();
  }
  function setBlock(tag: string) {
    restoreSel();
    try { document.execCommand('formatBlock', false, tag); } catch { /* */ }
    onInput();
  }
  function ancestor(tag: string): HTMLElement | null {
    const s = window.getSelection(); let n: Node | null = s?.anchorNode || null;
    while (n && n !== editorRef.current) { if (n.nodeType === 1 && (n as HTMLElement).tagName === tag) return n as HTMLElement; n = n.parentNode; }
    return null;
  }
  function currentCell(): HTMLTableCellElement | null {
    const s = window.getSelection(); let n: Node | null = s?.anchorNode || null;
    while (n && n !== editorRef.current) { if (n.nodeType === 1 && /^T[DH]$/.test((n as HTMLElement).tagName)) return n as HTMLTableCellElement; n = n.parentNode; }
    return null;
  }

  function applyColor(cmd: 'foreColor' | 'hiliteColor', color: string) {
    restoreSel();
    try { document.execCommand('styleWithCSS', false, 'true' as any); } catch { /* */ }
    try { document.execCommand(cmd, false, color); } catch { /* */ }
    onInput();
  }

  function toggleChecklist() {
    editorRef.current?.focus();
    let ul = ancestor('UL');
    if (!ul) {
      const before = new Map(Array.from(editorRef.current?.querySelectorAll('li') || [])
        .map((li) => [li, !!li.parentElement?.classList.contains('cbx-tasklist')] as const));
      try { document.execCommand('insertUnorderedList'); } catch { /* */ }
      // In an empty document Chrome leaves the cursor outside the list it made.
      ul = ancestor('UL')
        || Array.from(editorRef.current?.querySelectorAll('li') || []).find((li) => !before.has(li))?.closest('ul') || null;
      if (ul) { splitFromJoinedList(ul, before); ul.classList.remove('cbx-tasklist'); }
    }
    if (ul) {
      const on = ul.classList.toggle('cbx-tasklist');
      if (on) ul.querySelectorAll(':scope > li').forEach((li) => { if (!li.hasAttribute('data-checked')) li.setAttribute('data-checked', 'false'); });
    }
    onInput();
  }

  function onEditorKeyDown(e: React.KeyboardEvent) {
    if (slash.open) {
      const items = filteredSlash();
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlash((s) => ({ ...s, index: items.length ? Math.min(items.length - 1, s.index + 1) : 0 })); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlash((s) => ({ ...s, index: Math.max(0, s.index - 1) })); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { if (items.length) { e.preventDefault(); runSlash(items[Math.min(slash.index, items.length - 1)].key); } return; }
      if (e.key === 'Escape') { e.preventDefault(); closeSlash(); return; }
    }
  }

  // checklist toggle + prevent editing checkbox glyph
  function onEditorClick(e: React.MouseEvent) {
    const target = e.target as HTMLElement;
    const li = target.closest?.('li') as HTMLLIElement | null;
    if (li && li.parentElement?.classList.contains('cbx-tasklist')) {
      const rect = li.getBoundingClientRect();
      if (e.clientX - rect.left < 30) {
        li.setAttribute('data-checked', li.getAttribute('data-checked') === 'true' ? 'false' : 'true');
        onInput();
        e.preventDefault();
      }
    }
  }

  // ---- table ops ----
  function insertTable(rows: number, cols: number) {
    let html = '<table class="cbx-table"><tbody>';
    for (let i = 0; i < rows; i++) { html += '<tr>'; for (let j = 0; j < cols; j++) html += '<td><br></td>'; html += '</tr>'; }
    html += '</tbody></table><p><br></p>';
    insertHtmlAtCursor(html);
  }
  function tableAddRow(after: boolean) {
    const cell = currentCell(); if (!cell) { toast('Place the cursor inside a table', 'warning'); return; }
    const row = cell.parentElement as HTMLTableRowElement;
    const n = row.children.length;
    const tr = document.createElement('tr');
    for (let i = 0; i < n; i++) { const td = document.createElement('td'); td.innerHTML = '<br>'; tr.appendChild(td); }
    row.parentElement!.insertBefore(tr, after ? row.nextSibling : row);
    onInput();
  }
  function tableAddCol(after: boolean) {
    const cell = currentCell(); if (!cell) { toast('Place the cursor inside a table', 'warning'); return; }
    const idx = Array.from(cell.parentElement!.children).indexOf(cell);
    const table = cell.closest('table')!;
    table.querySelectorAll('tr').forEach((tr) => {
      const td = document.createElement('td'); td.innerHTML = '<br>';
      const ref = tr.children[idx];
      tr.insertBefore(td, after ? (ref ? ref.nextSibling : null) : ref);
    });
    onInput();
  }
  function tableDelRow() {
    const cell = currentCell(); if (!cell) return;
    const row = cell.parentElement as HTMLTableRowElement;
    const table = cell.closest('table')!;
    if (table.querySelectorAll('tr').length > 1) row.remove(); else table.remove();
    onInput();
  }
  function tableDelCol() {
    const cell = currentCell(); if (!cell) return;
    const idx = Array.from(cell.parentElement!.children).indexOf(cell);
    const table = cell.closest('table')!;
    const rows = Array.from(table.querySelectorAll('tr'));
    if (rows[0] && rows[0].children.length <= 1) { table.remove(); onInput(); return; }
    rows.forEach((tr) => tr.children[idx]?.remove());
    onInput();
  }

  // ---- link / image ----
  function openLink() {
    saveSel();
    const s = window.getSelection();
    setLinkText(s && !s.isCollapsed ? s.toString() : '');
    setLinkUrl(''); setLinkOpen(true);
  }
  function confirmLink() {
    if (!linkUrl.trim()) return;
    const url = /^(https?:|mailto:|\/)/i.test(linkUrl.trim()) ? linkUrl.trim() : `https://${linkUrl.trim()}`;
    const s = window.getSelection();
    if (s && !s.isCollapsed) { restoreSel(); try { document.execCommand('createLink', false, url); } catch { /* */ } onInput(); }
    else insertHtmlAtCursor(`<a href="${escapeHtml(url)}">${escapeHtml(linkText.trim() || url)}</a>&nbsp;`);
    setLinkOpen(false);
  }
  function openImage() { saveSel(); setImageUrl(''); setImageOpen(true); }
  function insertImageSrc(src: string) {
    insertHtmlAtCursor(`<img src="${escapeHtml(src)}" alt=""><p><br></p>`);
    setImageOpen(false);
  }
  async function onPickImageFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) e.target.value = '';
    if (file) await uploadImage(file);
  }
  async function uploadImage(file: File) {
    setUploading(true);
    try {
      const dir = path.split('/').slice(0, -1).join('/') || '/';
      // Pasted and camera pictures often share one name ("image.png"), and an
      // upload replaces a file of the same name: another picture in a document.
      const dot = file.name.lastIndexOf('.');
      const [stem, ext] = dot > 0 ? [file.name.slice(0, dot), file.name.slice(dot)] : [file.name || 'image', ''];
      const named = new File([file], `${stem} ${Date.now()}${ext}`, { type: file.type, lastModified: file.lastModified });
      const res = await api.files.upload(dir, [named]);
      const saved = res.saved?.[0];
      if (!saved) throw new Error('upload returned no path');
      insertImageSrc(api.files.rawUrl(saved));
      toast('Image inserted', 'success');
    } catch (err: any) {
      toast('Upload failed', 'error', err?.message);
    } finally {
      setUploading(false);
    }
  }

  // ---- paste sanitization ----
  function onPaste(e: React.ClipboardEvent) {
    const html = e.clipboardData.getData('text/html');
    const text = e.clipboardData.getData('text/plain');
    e.preventDefault();
    const picture = Array.from(e.clipboardData.files || []).find(file => file.type.startsWith('image/'));
    if (picture && !html && !text) {
      saveSel();
      void uploadImage(picture);
      return;
    }
    if (html) {
      const clean = sanitizeHtml(html);
      try { document.execCommand('insertHTML', false, clean); } catch { document.execCommand('insertText', false, text); }
    } else {
      document.execCommand('insertText', false, text);
    }
    onInput();
  }

  // ---- AI ----
  async function runAi(action: AiAction) {
    const isTranslation = action.key === 'translate';
    const translationReady = aiMode !== 'disabled' && !!translationPrefs && !!translationCaps &&
      (translationPrefs.provider === 'external' ? translationCaps.externalAllowed : translationCaps.localConfigured);
    if (isTranslation && !translationReady) {
      toast('Translation provider unavailable', 'warning', 'Choose an available engine in Settings → AI & Privacy.');
      return;
    }
    if (!isTranslation && aiAvailable === false) { toast('AI provider is offline', 'warning'); return; }
    const el = editorRef.current; if (!el) return;
    const s = window.getSelection();
    let selText = ''; let range: Range | null = null;
    if (s && s.rangeCount && el.contains(s.anchorNode) && !s.isCollapsed) { selText = s.toString(); range = s.getRangeAt(0).cloneRange(); }
    const whole = el.innerText || '';
    const text = selText.trim() ? selText : whole;
    if (!text.trim()) { toast('Nothing to work with', 'warning', 'Write or select some text first.'); return; }
    aiSel.current = { range, hasSel: !!selText.trim() };
    const actionId = action.targetLanguage ? `${action.key}:${action.targetLanguage}` : action.key;
    setAiBusy(actionId); setSuggestion(null);
    try {
      const res = await api.ai.docAction(action.key, text, action.targetLanguage);
      setSuggestion({ action, text: res.suggestion });
      setPanelOpen(true); setMobileAi(true);
    } catch (e: any) {
      toast('AI request failed', 'error', e?.message);
    } finally {
      setAiBusy(null);
    }
  }

  function approveSuggestion() {
    if (!suggestion) return;
    const el = editorRef.current; if (!el) return;
    const { action, text } = suggestion;
    const { range, hasSel } = aiSel.current;
    if (action.replace && hasSel && range) {
      el.focus();
      const s = window.getSelection(); s?.removeAllRanges(); s?.addRange(range);
      try { document.execCommand('insertHTML', false, markdownToHtml(text)); } catch { /* */ }
    } else if (action.key === 'title') {
      const clean = text.replace(/^#+\s*/, '').trim();
      el.innerHTML = `<h1>${escapeHtml(clean)}</h1>` + el.innerHTML;
    } else {
      el.innerHTML = el.innerHTML + markdownToHtml(text);
    }
    onInput();
    setSuggestion(null); setMobileAi(false);
    toast('Applied', 'success');
  }

  // ---- voice (shared helper) ----
  async function toggleMic() {
    if (recording) {
      const rec = recRef.current;
      recRef.current = null;
      setRecording(false);
      if (!rec) return;
      setTranscribing(true);
      try {
        const text = await rec.stop();
        if (text && text.trim()) insertHtmlAtCursor(escapeHtml(text.trim()) + '&nbsp;');
        else toast('No speech detected', 'warning', 'Try speaking a little louder or longer.');
      } catch (e: any) {
        toast('Transcription failed', 'error', e?.message);
      } finally {
        setTranscribing(false);
      }
      return;
    }
    const reason = voice.unavailableReason();
    if (reason) { toast('Voice unavailable', 'warning', reason); return; }
    if (micAvailable === false) { toast('Voice transcription is offline', 'warning', 'The dictation service is not running right now.'); return; }
    saveSel();
    try {
      const rec = await voice.start();
      recRef.current = rec;
      setRecording(true);
    } catch (e: any) {
      toast('Microphone error', 'error', e?.message);
    }
  }

  // ---- versions ----
  async function openVersions() {
    setVersionsOpen(true); setVersions(null);
    try {
      // Merge history from the current path plus any pre-rename paths so a rename
      // never hides earlier versions (backend keys versions by path).
      const paths = [path, ...prevPaths.filter((p) => p !== path)];
      const lists = await Promise.all(paths.map((p) => api.files.versions(p).catch(() => [] as any[])));
      const seen = new Set<string>();
      const merged: any[] = [];
      for (const list of lists) {
        for (const v of list) {
          const id = String(v.id ?? v.versionId ?? v.version ?? v.name);
          if (seen.has(id)) continue;
          seen.add(id);
          merged.push(v);
        }
      }
      merged.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      setVersions(merged);
    } catch { setVersions([]); }
  }
  // A snapshot is taken when a save REPLACES content, so its timestamp is that save's time — shown with the time of day, several saves share a date.
  const versionWhen = (v: any): string => {
    const raw = v.createdAt ?? v.modifiedAt ?? v.timestamp ?? v.date;
    const d = raw ? new Date(parseUtcTs(String(raw))) : null;
    return d && !isNaN(d.getTime()) ? d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  };
  async function restoreVersion(v: any) {
    const vid = String(v.id ?? v.versionId ?? v.version ?? v.name);
    setRestoring(vid);
    try {
      if (pendingRef.current || saveInFlightRef.current) await runSave();
      if (pendingRef.current || conflictRef.current) throw new Error('Your latest text is not saved yet. Save it first, then restore.');
      const restored = await api.files.restoreVersion(path, vid, revisionRef.current);
      revisionRef.current = restored.revision;
      const r = await api.files.content(path);
      revisionRef.current = r.revision;
      const raw = r.content ?? '';
      if (pinnedRef.current) {
        const refreshed = await refreshOfflineEditable({
          accountId, kind: 'document', path, title: baseName(path), content: raw,
          revision: r.revision, serverUpdatedAt: r.modifiedAt,
        }).catch(() => null);
        if (refreshed) setOfflineCopy(refreshed);
      }
      installDocumentContent(raw);
      setSaveState('saved'); setLastSaved(new Date());
      setVersionsOpen(false);
      toast('Version restored', 'success');
    } catch (e: any) {
      toast('Restore failed', 'error', e?.message);
    } finally {
      setRestoring(null);
    }
  }

  // ---- rename / delete ----
  function openRename() { setRenameName(baseName(path)); setRenameOpen(true); }
  async function confirmRename() {
    const base = renameName.trim();
    if (!base) return;
    setRenaming(true);
    try {
      // flush any pending edits to the current path before renaming
      if (pendingRef.current || saveInFlightRef.current) {
        if (editorRef.current) htmlRef.current = editorRef.current.innerHTML;
        await runSave();
        if (pendingRef.current || conflictRef.current) {
          throw new Error('Save or resolve the current changes before renaming.');
        }
      }
      const newName = base.replace(DOC_EXT_RE, '') + (extOf(path) || '.cbxdoc');
      const res = await api.files.rename(path, newName);
      const offlineMoved = !pinnedRef.current || !!await moveOfflineEditable(
        accountId, 'document', path, res.path, baseName(res.path),
      ).catch(() => null);
      pendingRef.current = false; // don't let the unmount effect re-save the old path
      setRenameOpen(false);
      toast('Document renamed', offlineMoved ? 'success' : 'warning', offlineMoved ? undefined : 'The browser could not update its offline copy. Re-pin the renamed document when local storage is available.');
      // Carry this doc's old path(s) forward so its version history (keyed by
      // path server-side) stays reachable after the rename.
      const carried = [path, ...prevPaths].filter((p, i, a) => p !== res.path && a.indexOf(p) === i);
      const prevQ = carried.length ? `&prev=${encodeURIComponent(JSON.stringify(carried))}` : '';
      await dialogEntryGone();
      nav(`/documents?path=${encodeURIComponent(res.path)}${prevQ}`, { replace: true });
    } catch (e: any) {
      toast('Rename failed', 'error', e?.message);
    } finally {
      setRenaming(false);
    }
  }
  async function confirmDelete() {
    if (offlineCopy?.dirty) {
      toast('This document has unsynced offline changes', 'warning', 'Sync or resolve them before deleting the document.');
      return;
    }
    // Let the last words reach the server first, so the copy in Trash is complete.
    if (pendingRef.current || saveInFlightRef.current) await runSave();
    const unsaved = pendingRef.current;
    try {
      pendingRef.current = false; // don't re-save on unmount
      await api.files.delete([path]);
      const offlineRemoved = !pinnedRef.current || await removeOfflineEditable(accountId, 'document', path).catch(() => false);
      toast('Document deleted', offlineRemoved ? 'success' : 'warning', offlineRemoved ? undefined : 'The browser could not remove its offline copy.');
      nav('/documents');
    } catch (e: any) {
      if (unsaved) { pendingRef.current = true; persist(); }
      toast('Delete failed', 'error', e?.message);
    }
  }

  // ---- render guards ----
  if (loading) return <div className="animate-fade-in"><PageLoader /></div>;
  if (openFailed) return (
    <div role="alert" className="animate-fade-in">
      <EmptyState
        icon={<Icon.Warning size={30} />}
        title="Couldn't open this document"
        subtitle={openFailed.tooLarge
          ? 'This file is too large to edit here. You can still download it from Files.'
          : openFailed.draftKept
          ? 'Aerie cannot be reached right now. The changes you made are kept on this device.'
          : 'Aerie cannot be reached right now. The document itself is not affected.'}
        action={<div className="flex flex-wrap justify-center gap-2">
          <button className="btn-primary" onClick={() => { setOpenFailed(null); setLoading(true); setOpenAttempt(n => n + 1); }}><Icon.Refresh size={16} />Try again</button>
          <button className="btn-secondary" onClick={() => nav('/documents')}><Icon.ChevronLeft size={16} />Back to documents</button>
        </div>}
      />
    </div>
  );
  if (notFound) return (
    <div className="animate-fade-in">
      <EmptyState
        icon={<Icon.Warning size={30} />}
        title="Document not found"
        subtitle="This file may have been moved or deleted."
        action={<button className="btn-secondary" onClick={() => nav('/documents')}><Icon.ChevronLeft size={16} />Back to documents</button>}
      />
    </div>
  );

  const readMin = Math.max(1, Math.round(words / 200));
  const blockLabel = blockTag === 'H1' ? 'Heading 1' : blockTag === 'H2' ? 'Heading 2' : blockTag === 'H3' ? 'Heading 3' : blockTag === 'BLOCKQUOTE' ? 'Quote' : blockTag === 'PRE' ? 'Code' : 'Normal';

  const saveLabel =
    saveState === 'saving' ? 'Saving…' :
    saveState === 'offline' ? 'Saved on this device · waiting to sync' :
    saveState === 'error' ? 'Not saved yet' :
    saveState === 'saved' ? (lastSaved ? `Saved ${lastSaved.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Saved ✓') :
    'All changes saved';

  const translationReady = aiMode !== 'disabled' && !!translationPrefs && !!translationCaps &&
    (translationPrefs.provider === 'external' ? translationCaps.externalAllowed : translationCaps.localConfigured);
  const translationActions: AiAction[] = (translationPrefs?.languages || []).map(targetLanguage => ({
    key: 'translate',
    targetLanguage,
    label: `Translate to ${translatedLanguageName(targetLanguage)}`,
    icon: <Icon.Cloud size={15} />,
    desc: translationPrefs?.provider === 'external'
      ? translationCaps?.externalName || 'Configured cloud provider'
      : translationCaps?.localName || 'Configured local provider',
    replace: true,
  }));
  const visibleAiActions = [...AI_ACTIONS.slice(0, 8), ...translationActions, ...AI_ACTIONS.slice(8)];

  // shared AI body
  const aiBody = (
    <>
      {aiAvailable === false && (
        <div className="mx-3 mt-3 flex items-center gap-2 text-xs text-accent-amber bg-accent-amber/10 rounded-lg px-3 py-2">
          <Icon.Warning size={14} /> Local AI offline
        </div>
      )}
      <div className="flex-1 overflow-y-auto p-3">
        {suggestion ? (
          <div className="animate-fade-in">
            <div className="flex items-center gap-2 mb-2">
              <span className="text-brand-400">{suggestion.action.icon}</span>
              <span className="text-sm font-semibold text-white">{suggestion.action.label}</span>
              <Badge color="brand">{aiSel.current.hasSel && suggestion.action.replace ? 'replace' : suggestion.action.key === 'title' ? 'title' : 'append'}</Badge>
            </div>
            <div className="card !p-3 bg-ink-950/50 text-sm text-slate-200 leading-relaxed whitespace-pre-wrap max-h-[46vh] overflow-y-auto">
              {suggestion.text}
            </div>
            <div className="flex gap-2 mt-3">
              <button className="btn-primary flex-1 justify-center" onClick={approveSuggestion}><Icon.Check size={15} />Approve</button>
              <button className="btn-secondary" onClick={() => setSuggestion(null)}>Dismiss</button>
            </div>
            <p className="text-[11px] muted mt-2 text-center">Review before applying — nothing changes until you approve.</p>
          </div>
        ) : (
          <>
            <p className="text-xs text-slate-500 font-medium px-1 mb-2">Select text, or run on the whole document</p>
            <div className="space-y-1">
              {visibleAiActions.map((a) => {
                const actionId = a.targetLanguage ? `${a.key}:${a.targetLanguage}` : a.key;
                const disabled = !!aiBusy || (a.key === 'translate' ? !translationReady : aiAvailable === false);
                return <button key={actionId} onClick={() => runAi(a)} disabled={disabled}
                  className="w-full flex items-center gap-3 px-2.5 py-2 rounded-xl hover:bg-white/[0.05] transition-colors text-left disabled:opacity-40 disabled:cursor-not-allowed group">
                  <span className="w-8 h-8 rounded-lg grid place-items-center bg-white/[0.05] text-slate-300 group-hover:text-brand-300 group-hover:bg-brand-500/15 transition-colors shrink-0">
                    {aiBusy === actionId ? <Spinner size={14} /> : a.icon}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm text-white truncate">{a.label}</span>
                    <span className="block text-[11px] muted truncate">{a.desc}</span>
                  </span>
                </button>;
              })}
            </div>
            <button type="button" onClick={() => nav('/settings?tab=ai')}
              className="mt-3 w-full rounded-lg px-2.5 py-2 text-left text-xs text-brand-300 hover:bg-brand-500/10">
              Choose translation engine & languages…
            </button>
          </>
        )}
      </div>
    </>
  );

  const tbBtn = 'h-9 min-w-9 px-2 rounded-lg flex items-center justify-center text-slate-300 hover:bg-white/[0.07] hover:text-white transition-colors shrink-0';
  const isActive = (k: string) => activeFmt.has(k);

  return (
    <div ref={rootRef} className="animate-fade-in flex flex-col h-[calc(100dvh-7rem)] -mt-2" style={keyboardHeight ? { height: keyboardHeight } : undefined}>
      {/* top bar */}
      <div className="flex items-center gap-2 sm:gap-3 pb-3 border-b border-white/[0.06]">
        <button className="icon-btn shrink-0" onClick={() => nav('/documents')} title="Back"><Icon.ChevronLeft size={18} /></button>
        <div className="w-8 h-8 rounded-lg bg-brand-500 place-items-center text-ink-950 shrink-0 hidden sm:grid"><Icon.Doc size={16} /></div>
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-semibold text-white truncate leading-tight">{baseName(path)}</h1>
          <div className="flex items-center gap-1.5 text-xs">
            {saveState === 'saving' && <Spinner size={11} />}
            <span className={cx('muted hidden sm:inline', saveState === 'error' && 'text-accent-red', saveState === 'offline' && 'text-accent-amber', saveState === 'saved' && 'text-accent-green')}>{saveLabel}</span>
            <span className="muted sm:hidden">{words.toLocaleString()} words</span>
            {offlineCopy && saveState !== 'offline' && (
              <span className={cx('hidden md:flex items-center gap-1', offlineCopy.conflict ? 'text-accent-red' : offlineCopy.dirty ? 'text-accent-amber' : 'text-accent-green')}>
                <Icon.Download size={11} />{offlineCopy.conflict ? 'Review offline changes' : offlineCopy.dirty ? 'Waiting to sync' : 'Available offline'}
              </span>
            )}
            {!recoveryStorageAvailable && (
              <span role="status" className="text-accent-amber flex items-center gap-1" title="Browser recovery storage is unavailable. Unsaved changes are protected only after the server save finishes.">
                <Icon.Warning size={12} /><span className="hidden md:inline">Local recovery unavailable</span>
              </span>
            )}
          </div>
        </div>

        <span className="hidden md:block text-xs text-slate-500 mr-1 tabular-nums">{words.toLocaleString()} words</span>
        <button className={cx('icon-btn shrink-0 hidden sm:grid', serif && 'text-brand-300')} onClick={() => setSerif((v) => !v)} title={serif ? 'Serif font' : 'Sans font'}>
          <span className={cx('text-[15px] font-semibold', serif && 'font-serif')} style={serif ? { fontFamily: 'Georgia, serif' } : undefined}>Aa</span>
        </button>
        <button className="icon-btn shrink-0" onClick={openVersions} title="Version history"><Icon.Clock size={17} /></button>
        <Menu
          trigger={<button className="icon-btn shrink-0" title="More"><Icon.More size={17} /></button>}
          items={[
            { label: 'Save now', icon: <Icon.Download size={15} />, onClick: () => void saveNow() },
            { label: offlineCopy ? 'Remove offline copy' : 'Make available offline', icon: offlineCopy ? <Icon.Close size={15} /> : <Icon.Download size={15} />, onClick: () => void toggleEditorOffline() },
            { label: 'Export as Word (.docx)', icon: <Icon.Download size={15} />, onClick: () => void exportAs('docx') },
            { label: 'Export as OpenDocument (.odt)', icon: <Icon.Download size={15} />, onClick: () => void exportAs('odt') },
            { label: 'Rename', icon: <Icon.Edit size={15} />, onClick: openRename },
            { label: 'Find & replace', icon: <Icon.Search size={15} />, onClick: () => setFindOpen(true) },
            { label: serif ? 'Sans-serif font' : 'Serif font', icon: <Icon.Edit size={15} />, onClick: () => setSerif((v) => !v) },
            { label: 'Version history', icon: <Icon.Clock size={15} />, onClick: openVersions },
            { label: 'AI assistant', icon: <Icon.Sparkles size={15} />, onClick: () => { setPanelOpen(true); setMobileAi(true); } },
            { label: 'Open in Files', icon: <Icon.Files size={15} />, onClick: () => nav(`/files?path=${encodeURIComponent(path.split('/').slice(0, -1).join('/') || '/')}`) },
            { label: 'Delete document', icon: <Icon.Trash size={15} />, onClick: () => setDeleteOpen(true), danger: true, divider: true },
          ]}
        />
        <button className={cx('btn-secondary hidden sm:flex shrink-0', panelOpen && 'control-on')} onClick={() => setPanelOpen((o) => !o)}>
          <Icon.Sparkles size={16} /><span className="hidden lg:inline">AI</span>
        </button>
        <button className="btn-primary shrink-0" aria-label="Save" onClick={() => void saveNow()}><Icon.Check size={16} /><span className="hidden sm:inline">Save</span></button>
      </div>

      {/* formatting toolbar — horizontally scrollable, no page overflow */}
      <div className="overflow-x-auto border-b border-white/[0.06] py-1.5 -mx-1 px-1" style={{ scrollbarWidth: 'thin' }}>
        <div className="flex items-center gap-0.5 w-max">
          <button type="button" className={tbBtn} title="Undo" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('undo')}><span className="text-lg leading-none">↶</span></button>
          <button type="button" className={tbBtn} title="Redo" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('redo')}><span className="text-lg leading-none">↷</span></button>
          <div className="w-px h-5 bg-white/[0.08] mx-1 shrink-0" />

          {/* block style */}
          <Pop title="Paragraph style" onOpen={saveSel} trigger={<><span className="text-[13px] font-medium">{blockLabel}</span><Icon.ChevronDown size={13} /></>} panelClass="min-w-[168px]">
            {(close) => (
              <div className="space-y-0.5">
                {[
                  { t: 'P', label: 'Normal text', cls: 'text-sm' },
                  { t: 'H1', label: 'Heading 1', cls: 'text-lg font-bold' },
                  { t: 'H2', label: 'Heading 2', cls: 'text-base font-bold' },
                  { t: 'H3', label: 'Heading 3', cls: 'text-sm font-semibold' },
                  { t: 'BLOCKQUOTE', label: 'Quote', cls: 'text-sm italic' },
                  { t: 'PRE', label: 'Code block', cls: 'text-sm font-mono' },
                ].map((o) => (
                  <button key={o.t} className={cx('w-full text-left px-3 py-1.5 rounded-lg hover:bg-white/[0.06] text-slate-200', blockTag === o.t && 'bg-ink-700 !text-brand-400', o.cls)}
                    onClick={() => { setBlock(o.t); close(); }}>{o.label}</button>
                ))}
              </div>
            )}
          </Pop>
          <div className="w-px h-5 bg-white/[0.08] mx-1 shrink-0" />

          <button type="button" className={cx(tbBtn, isActive('bold') && tbOn)} title="Bold" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('bold')}><span className="font-bold">B</span></button>
          <button type="button" className={cx(tbBtn, isActive('italic') && tbOn)} title="Italic" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('italic')}><span className="italic" style={{ fontFamily: 'Georgia, serif' }}>I</span></button>
          <button type="button" className={cx(tbBtn, isActive('underline') && tbOn)} title="Underline" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('underline')}><span className="underline">U</span></button>
          <button type="button" className={cx(tbBtn, isActive('strikeThrough') && tbOn)} title="Strikethrough" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('strikeThrough')}><span className="line-through">S</span></button>

          {/* text color */}
          <Pop title="Text color" onOpen={saveSel} trigger={<span className="relative"><span className="font-semibold text-[15px] leading-none">A</span><span className="absolute -bottom-1 left-0 right-0 h-1 rounded" style={{ background: 'currentColor' }} /></span>}>
            {(close) => (
              <div className="grid grid-cols-5 gap-1.5 p-0.5 w-[168px]">
                {TEXT_COLORS.map((c) => (
                  <button key={c} title={c} className="w-7 h-7 rounded-lg border border-white/10 hover:scale-110 transition-transform" style={{ background: c }} onClick={() => { applyColor('foreColor', c); close(); }} />
                ))}
              </div>
            )}
          </Pop>
          {/* highlight */}
          <Pop title="Highlight" onOpen={saveSel} trigger={<span className="relative"><span className="font-semibold text-[15px] leading-none px-0.5 rounded" style={{ background: '#fde68a', color: '#1e293b' }}>H</span></span>}>
            {(close) => (
              <div className="w-[168px]">
                <div className="grid grid-cols-4 gap-1.5 p-0.5">
                  {HILITE_COLORS.map((c) => (
                    <button key={c} title={c} className="w-7 h-7 rounded-lg border border-white/10 hover:scale-110 transition-transform" style={{ background: c }} onClick={() => { applyColor('hiliteColor', c); close(); }} />
                  ))}
                </div>
                <button className="w-full mt-1.5 text-xs text-slate-300 hover:text-white px-2 py-1.5 rounded-lg hover:bg-white/[0.06]" onClick={() => { applyColor('hiliteColor', 'transparent'); close(); }}>Clear highlight</button>
              </div>
            )}
          </Pop>
          <div className="w-px h-5 bg-white/[0.08] mx-1 shrink-0" />

          <button type="button" className={cx(tbBtn, isActive('insertUnorderedList') && !isActive('task') && tbOn)} title="Bullet list" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertUnorderedList')}><Icon.List size={16} /></button>
          <button type="button" className={cx(tbBtn, isActive('insertOrderedList') && tbOn)} title="Numbered list" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertOrderedList')}><span className="text-[12px] font-semibold tracking-tight">1.</span></button>
          <button type="button" className={cx(tbBtn, isActive('task') && tbOn)} title="Checklist" onMouseDown={(e) => e.preventDefault()} onClick={toggleChecklist}><Icon.Check size={16} /></button>
          <button type="button" className={cx(tbBtn, blockTag === 'BLOCKQUOTE' && tbOn)} title="Quote" onMouseDown={(e) => e.preventDefault()} onClick={() => setBlock('BLOCKQUOTE')}><span className="text-lg leading-none">”</span></button>
          <button type="button" className={cx(tbBtn, blockTag === 'PRE' && tbOn)} title="Code block" onMouseDown={(e) => e.preventDefault()} onClick={() => setBlock('PRE')}><span className="font-mono text-[13px]">{'{ }'}</span></button>
          <div className="w-px h-5 bg-white/[0.08] mx-1 shrink-0" />

          {/* alignment */}
          <button type="button" className={cx(tbBtn, !isActive('justifyCenter') && !isActive('justifyRight') && 'text-slate-300')} title="Align left" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('justifyLeft')}>
            <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round"><path d="M4 6h16M4 10h10M4 14h16M4 18h10" /></svg>
          </button>
          <button type="button" className={cx(tbBtn, isActive('justifyCenter') && tbOn)} title="Align center" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('justifyCenter')}>
            <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round"><path d="M4 6h16M7 10h10M4 14h16M7 18h10" /></svg>
          </button>
          <button type="button" className={cx(tbBtn, isActive('justifyRight') && tbOn)} title="Align right" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('justifyRight')}>
            <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round"><path d="M4 6h16M10 10h10M4 14h16M10 18h10" /></svg>
          </button>
          <div className="w-px h-5 bg-white/[0.08] mx-1 shrink-0" />

          <button type="button" className={tbBtn} title="Insert link" onMouseDown={(e) => e.preventDefault()} onClick={openLink}><Icon.Link size={16} /></button>
          <button type="button" className={tbBtn} title="Insert image" onMouseDown={(e) => e.preventDefault()} onClick={openImage}><Icon.Image size={16} /></button>

          {/* table menu */}
          <Pop title="Table" onOpen={saveSel} align="right" trigger={<><Icon.Sheet size={16} /><Icon.ChevronDown size={12} /></>} panelClass="min-w-[190px]">
            {(close) => (
              <div className="space-y-0.5">
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-white/[0.06] text-slate-200 text-sm flex items-center gap-2" onClick={() => { insertTable(3, 3); close(); }}><Icon.Plus size={14} />Insert 3×3 table</button>
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-white/[0.06] text-slate-200 text-sm flex items-center gap-2" onClick={() => { insertTable(2, 2); close(); }}><Icon.Plus size={14} />Insert 2×2 table</button>
                <div className="my-1 border-t border-white/[0.06]" />
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-white/[0.06] text-slate-200 text-sm" onClick={() => { tableAddRow(true); close(); }}>Add row below</button>
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-white/[0.06] text-slate-200 text-sm" onClick={() => { tableAddRow(false); close(); }}>Add row above</button>
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-white/[0.06] text-slate-200 text-sm" onClick={() => { tableAddCol(true); close(); }}>Add column right</button>
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-white/[0.06] text-slate-200 text-sm" onClick={() => { tableAddCol(false); close(); }}>Add column left</button>
                <div className="my-1 border-t border-white/[0.06]" />
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-accent-red/10 text-accent-red text-sm" onClick={() => { tableDelRow(); close(); }}>Delete row</button>
                <button className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-accent-red/10 text-accent-red text-sm" onClick={() => { tableDelCol(); close(); }}>Delete column</button>
              </div>
            )}
          </Pop>
          <button type="button" className={tbBtn} title="Horizontal rule" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertHorizontalRule')}><span className="text-slate-300">—</span></button>
          <div className="w-px h-5 bg-white/[0.08] mx-1 shrink-0" />

          {/* find & replace */}
          <button type="button" className={tbBtn} title="Find & replace (Ctrl/⌘+F)" onMouseDown={(e) => e.preventDefault()} onClick={() => setFindOpen(true)}><Icon.Search size={16} /></button>
          <div className="w-px h-5 bg-white/[0.08] mx-1 shrink-0" />

          {/* voice */}
          <button type="button" title={recording ? 'Tap to stop' : transcribing ? 'Transcribing…' : 'Dictate (voice)'} onClick={toggleMic} disabled={transcribing}
            className={cx('h-9 px-2.5 rounded-lg flex items-center gap-1.5 shrink-0 transition-colors disabled:opacity-40',
              recording ? 'bg-accent-red text-ink-950 animate-pulse' : 'text-slate-300 hover:bg-white/[0.07] hover:text-white')}>
            {transcribing ? <Spinner size={15} /> : <MicIcon size={16} />}
            <span className="text-[13px] font-medium">{recording ? 'Listening… tap to stop' : transcribing ? 'Transcribing…' : 'Talk'}</span>
          </button>
        </div>
      </div>

      {/* body */}
      <div className="flex-1 flex min-h-0 gap-4 pt-2">
        {/* writing surface */}
        <div className="flex-1 min-w-0 overflow-y-auto">
          <div className="relative max-w-3xl mx-auto px-1 sm:px-6 pb-28">
            {isEmpty && (
              <div className="pointer-events-none absolute left-1 sm:left-6 top-6 text-slate-500 text-[17px]" style={{ fontFamily: serif ? 'Georgia, serif' : undefined }}>
                Start writing…
              </div>
            )}
            <div
              ref={editorRef}
              contentEditable
              suppressContentEditableWarning
              role="textbox"
              aria-multiline="true"
              spellCheck
              onInput={onInput}
              onKeyDown={onEditorKeyDown}
              onClick={onEditorClick}
              onPaste={onPaste}
              className={cx('doc-editor aerie-plain-focus outline-none min-h-[70vh] py-6 text-slate-100', serif && 'doc-serif', isPlainTextPath(path) && 'whitespace-pre-wrap')}
            />
          </div>
        </div>

        {/* AI panel — desktop side */}
        {panelOpen && (
          <aside className="w-72 xl:w-80 shrink-0 hidden sm:flex flex-col glass-strong rounded-2xl overflow-hidden animate-scale-in">
            <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.06]">
              <div className="flex items-center gap-2">
                <Icon.Sparkles size={16} className="text-brand-400" />
                <span className="font-semibold text-white text-sm">AI assistant</span>
              </div>
              <button className="icon-btn !w-7 !h-7" onClick={() => setPanelOpen(false)} aria-label="Close AI panel"><Icon.Close size={15} /></button>
            </div>
            {aiBody}
          </aside>
        )}
      </div>

      {/* footer */}
      <div className="flex items-center justify-between gap-3 pt-2 mt-1 border-t border-white/[0.06] text-[11px] text-slate-500">
        <span className="tabular-nums">{words.toLocaleString()} words · {chars.toLocaleString()} chars · ~{readMin} min read</span>
        <span className={cx('sm:hidden', saveState === 'error' && 'text-accent-red', saveState === 'offline' && 'text-accent-amber', saveState === 'saved' && 'text-accent-green')}>{saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved ✓' : saveState === 'offline' ? 'On device · waiting to sync' : saveState === 'error' ? 'Not saved yet' : ''}</span>
      </div>

      {/* mobile AI FAB */}
      {!keyboardHeight && <button onClick={() => setMobileAi(true)} aria-label="AI assistant" className="sm:hidden fixed bottom-24 right-5 z-30 w-14 h-14 rounded-full bg-brand-500 text-ink-950 grid place-items-center shadow-float active:scale-95 transition-transform">
        <Icon.Sparkles size={22} />
      </button>}

      {/* mobile AI bottom sheet */}
      {mobileAi && (
        <div className="sm:hidden fixed inset-0 z-40 flex flex-col justify-end animate-fade-in" onClick={() => setMobileAi(false)}>
          <div className="absolute inset-0 bg-ink-950/80" />
          <div className="relative glass-strong rounded-t-2xl flex flex-col max-h-[85vh] animate-scale-in" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.06] shrink-0">
              <div className="flex items-center gap-2">
                <Icon.Sparkles size={16} className="text-brand-400" />
                <span className="font-semibold text-white text-sm">AI assistant</span>
              </div>
              <button className="icon-btn !w-8 !h-8" onClick={() => setMobileAi(false)} aria-label="Close AI assistant"><Icon.Close size={16} /></button>
            </div>
            {aiBody}
          </div>
        </div>
      )}

      <Modal open={!!recovery} onClose={() => {}} title="Recover document draft" size="md" dismissible={false}
        footer={<>
          <button type="button" className="btn-secondary" disabled={!recovery || resolvingRecovery}
            onClick={() => recovery && downloadRecoveryDraft(recovery,
              `${baseName(path)} recovered${extOf(path) || '.html'}`, markdown ? 'text/markdown;charset=utf-8' : 'text/html;charset=utf-8')}>
            <Icon.Download size={15} />Download draft
          </button>
          <button type="button" className="btn-danger" disabled={resolvingRecovery} onClick={() => resolveRecovery('server')}>Discard draft, use server</button>
          <button type="button" className="btn-primary" disabled={resolvingRecovery} onClick={() => resolveRecovery('mine')}>
            {resolvingRecovery ? <Spinner size={15} /> : <Icon.Refresh size={15} />}Keep my draft
          </button>
        </>}>
        <div role="alert" className="space-y-3 text-sm text-slate-300">
          <p>{recoveryStored
            ? 'A saved recovery draft differs from the current server copy. Nothing will be discarded until you choose.'
            : 'This draft differs from the current server copy, but browser recovery storage is unavailable. Download it before leaving this page.'}</p>
          {recovery?.savedAt && <p className="text-xs muted">Draft {recoveryStored ? 'saved' : 'captured'} {formatRelative(recovery.savedAt)}</p>}
          <p className="text-xs muted">Keeping your draft creates a new version, so the server copy remains available in version history.</p>
          {recoveryError && <p role="alert" className="text-xs text-accent-red">{recoveryError}</p>}
        </div>
      </Modal>

      {/* version history */}
      <Modal open={versionsOpen} onClose={() => setVersionsOpen(false)} title="Version history" size="md">
        {versions === null ? (
          <div className="py-10"><Spinner /></div>
        ) : versions.length === 0 ? (
          <EmptyState icon={<Icon.Clock size={26} />} title="No previous versions" subtitle="Versions appear here as you edit and save over time." />
        ) : (
          <div className="space-y-2 max-h-[55vh] overflow-y-auto -mx-1 px-1">
            <div className="card !p-3 flex items-center gap-3">
              <div className="w-9 h-9 rounded-lg bg-brand-500/15 grid place-items-center text-brand-300 shrink-0"><Icon.Doc size={16} /></div>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-white truncate">Current</p>
                <p className="text-xs muted">What you are editing now</p>
              </div>
            </div>
            {versions.map((v, i) => {
              const vid = String(v.id ?? v.versionId ?? v.version ?? v.name ?? i);
              const when = versionWhen(v);
              return (
                <div key={vid} className="card !p-3 flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg bg-white/[0.05] grid place-items-center text-slate-400 shrink-0"><Icon.Clock size={16} /></div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-white">{when || `Snapshot ${vid.slice(0, 8)}`}</p>
                    <p className="text-xs muted">Content before this save{v.author ? ` · ${v.author}` : ''}{v.sizeBytes ? ` · ${v.sizeBytes} bytes` : ''}</p>
                  </div>
                  <button className="btn-secondary !py-1.5" onClick={() => setRestoreAsk(v)} disabled={restoring === vid}>
                    {restoring === vid ? <Spinner size={14} /> : <Icon.Refresh size={14} />}Restore
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </Modal>

      <ConfirmModal open={!!restoreAsk} onClose={() => setRestoreAsk(null)} onConfirm={() => { if (restoreAsk) void restoreVersion(restoreAsk); }}
        title="Restore this version?" confirmLabel="Restore"
        message={`The document is replaced by its content from before the save of ${(restoreAsk && versionWhen(restoreAsk)) || 'this snapshot'}. The currently saved content stays available in the version history.`} />

      {/* link modal */}
      <Modal open={linkOpen} onClose={() => setLinkOpen(false)} title="Insert link" size="sm"
        footer={<>
          <button className="btn-secondary" onClick={() => setLinkOpen(false)}>Cancel</button>
          <button className="btn-primary" onClick={confirmLink} disabled={!linkUrl.trim()}><Icon.Link size={15} />Insert</button>
        </>}>
        <div className="space-y-3">
          {linkText && <div><label className="text-xs muted block mb-1">Text</label><input className="input" value={linkText} onChange={(e) => setLinkText(e.target.value)} /></div>}
          <div><label className="text-xs muted block mb-1">URL</label>
            <input className="input" autoFocus placeholder="https://example.com" value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && confirmLink()} /></div>
        </div>
      </Modal>

      {/* image modal */}
      <Modal open={imageOpen} onClose={() => setImageOpen(false)} title="Insert image" size="sm">
        <div className="space-y-4">
          <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={onPickImageFile} />
          <button className="btn-secondary w-full justify-center" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
            {uploading ? <Spinner size={16} /> : <Icon.Upload size={16} />}{uploading ? 'Uploading…' : 'Upload from device'}
          </button>
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span className="flex-1 h-px bg-white/[0.08]" />or<span className="flex-1 h-px bg-white/[0.08]" />
          </div>
          <div>
            <label className="text-xs muted block mb-1">Image URL</label>
            <div className="flex gap-2">
              <input className="input" placeholder="https://…/image.png" value={imageUrl} onChange={(e) => setImageUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && imageUrl.trim() && insertImageSrc(imageUrl.trim())} />
              <button className="btn-primary shrink-0" onClick={() => imageUrl.trim() && insertImageSrc(imageUrl.trim())} disabled={!imageUrl.trim()}>Add</button>
            </div>
          </div>
        </div>
      </Modal>

      {/* slash quick-insert menu */}
      {slash.open && (() => {
        const items = filteredSlash();
        if (!items.length) return null;
        const maxH = 320;
        const below = slash.y + maxH + 8 < window.innerHeight;
        const top = below ? slash.y + 6 : Math.max(8, slash.y - maxH - 22);
        const left = Math.min(slash.x, window.innerWidth - 256);
        return (
          <div className="fixed z-[60] w-60 glass-strong rounded-xl shadow-float p-1.5 animate-scale-in" style={{ top, left, maxHeight: maxH, overflowY: 'auto' }}
            onMouseDown={(e) => e.preventDefault()}>
            <p className="text-xs text-slate-500 font-medium px-2 pt-1 pb-1.5">Insert block</p>
            {items.map((it, i) => (
              <button key={it.key}
                onMouseEnter={() => setSlash((s) => ({ ...s, index: i }))}
                onClick={() => runSlash(it.key)}
                className={cx('w-full flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-left transition-colors', i === slash.index ? 'bg-ink-700 text-white' : 'text-slate-200 hover:bg-white/[0.06]')}>
                <span className="w-8 h-8 rounded-lg grid place-items-center bg-white/[0.05] text-slate-300 shrink-0">{it.icon}</span>
                <span className="min-w-0">
                  <span className="block text-sm truncate">{it.label}</span>
                  <span className="block text-[11px] muted truncate">{it.hint}</span>
                </span>
              </button>
            ))}
          </div>
        );
      })()}

      {/* find & replace */}
      <Modal open={findOpen} onClose={() => setFindOpen(false)} title="Find & replace" size="sm">
        <div className="space-y-3">
          <div>
            <label className="text-xs muted block mb-1">Find</label>
            <input className="input" autoFocus placeholder="Search text" value={findText}
              onChange={(e) => { setFindText(e.target.value); setFindCount(countMatches(e.target.value, findCase)); }}
              onKeyDown={(e) => { if (e.key === 'Enter') findNext(); }} />
          </div>
          <div>
            <label className="text-xs muted block mb-1">Replace with</label>
            <input className="input" placeholder="Replacement text" value={replaceText} onChange={(e) => setReplaceText(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-300 cursor-pointer select-none">
            <input type="checkbox" className="accent-brand-500 w-4 h-4" checked={findCase} onChange={(e) => { setFindCase(e.target.checked); setFindCount(countMatches(findText, e.target.checked)); }} />
            Match case
          </label>
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-xs muted tabular-nums">{findText ? `${findCount} ${findCount === 1 ? 'match' : 'matches'}` : ''}</span>
            <div className="flex gap-2">
              <button className="btn-secondary !py-1.5" onClick={findNext} disabled={!findText}><Icon.Search size={14} />Find</button>
              <button className="btn-primary !py-1.5" onClick={replaceAll} disabled={!findText}><Icon.Refresh size={14} />Replace all</button>
            </div>
          </div>
        </div>
      </Modal>

      {/* rename */}
      <Modal open={renameOpen} onClose={() => setRenameOpen(false)} title="Rename document" size="sm"
        footer={<>
          <button className="btn-secondary" onClick={() => setRenameOpen(false)}>Cancel</button>
          <button className="btn-primary" onClick={confirmRename} disabled={!renameName.trim() || renaming}>
            {renaming ? <Spinner size={15} /> : <Icon.Check size={15} />}Rename
          </button>
        </>}>
        <label className="text-xs muted block mb-1">Document name</label>
        <input className="input" autoFocus value={renameName} onChange={(e) => setRenameName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && renameName.trim()) confirmRename(); }} />
      </Modal>

      {/* delete */}
      <ConfirmModal open={deleteOpen} onClose={() => setDeleteOpen(false)} onConfirm={confirmDelete}
        title="Delete document" danger confirmLabel="Delete"
        message={`Delete “${baseName(path)}”? This moves it to Trash.`} />

      {/* scoped editor styles */}
      <style>{`
        .doc-editor{font-size:17px;line-height:1.85;letter-spacing:.005em;color:${TONE.bone};}
        .doc-editor.doc-serif{font-family:Georgia,Cambria,"Times New Roman",serif;}
        .doc-editor:focus{outline:none;}
        .doc-editor h1{font-size:1.95rem;font-weight:700;color:${TONE.bone};margin:1.4rem 0 .7rem;letter-spacing:-.01em;line-height:1.2;}
        .doc-editor h2{font-size:1.5rem;font-weight:700;color:${TONE.bone};margin:1.25rem 0 .55rem;line-height:1.25;}
        .doc-editor h3{font-size:1.22rem;font-weight:600;color:${TONE.bone};margin:1.05rem 0 .45rem;}
        .doc-editor h4,.doc-editor h5,.doc-editor h6{font-weight:600;color:${TONE.bone};margin:.9rem 0 .35rem;}
        .doc-editor p{margin:.65rem 0;}
        .doc-editor ul,.doc-editor ol{margin:.6rem 0 .6rem 1.5rem;}
        .doc-editor ul{list-style:disc;} .doc-editor ol{list-style:decimal;}
        .doc-editor li{margin:.25rem 0;}
        .doc-editor ul.cbx-tasklist{list-style:none;margin-left:.2rem;}
        .doc-editor ul.cbx-tasklist>li{position:relative;padding-left:1.9em;list-style:none;}
        .doc-editor ul.cbx-tasklist>li::before{content:'';position:absolute;left:0;top:.28em;width:1.15em;height:1.15em;border:1.6px solid ${TONE.edge};border-radius:.35em;background:transparent;cursor:pointer;box-sizing:border-box;}
        .doc-editor ul.cbx-tasklist>li[data-checked="true"]::before{background:${TONE.clay};border-color:${TONE.clay};}
        .doc-editor ul.cbx-tasklist>li[data-checked="true"]::after{content:'';position:absolute;left:.36em;top:.4em;width:.32em;height:.6em;border:solid ${TONE.ink};border-width:0 .16em .16em 0;transform:rotate(45deg);pointer-events:none;}
        .doc-editor ul.cbx-tasklist>li[data-checked="true"]{color:${TONE.quiet};text-decoration:line-through;}
        .doc-editor blockquote{border-left:3px solid ${TONE.clay};padding:.2rem 0 .2rem 1rem;margin:.8rem 0;color:${TONE.quiet};font-style:italic;}
        .doc-editor pre{background:${TONE.ink};border:1px solid rgb(243 234 219/.18);border-radius:6px;padding:.9rem 1rem;margin:.8rem 0;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;line-height:1.6;white-space:pre-wrap;}
        .doc-editor code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.86em;background:rgb(243 234 219/.1);padding:.12em .4em;border-radius:4px;}
        .doc-editor pre code{background:none;padding:0;}
        .doc-editor strong,.doc-editor b{color:${TONE.bone};font-weight:700;}
        .doc-editor a{color:${TONE.lightClay};text-decoration:underline;}
        .doc-editor hr{border:none;border-top:1px solid rgb(243 234 219/.2);margin:1.4rem 0;}
        .doc-editor img{max-width:100%;height:auto;border-radius:6px;margin:.6rem 0;display:block;}
        .doc-editor table{border-collapse:collapse;width:100%;margin:.9rem 0;font-size:.95em;}
        .doc-editor table td,.doc-editor table th{border:1px solid rgb(243 234 219/.22);padding:.5rem .65rem;min-width:2.5rem;vertical-align:top;}
        .doc-editor table tr:first-child td{background:rgb(243 234 219/.06);font-weight:600;color:${TONE.bone};}
      `}</style>
    </div>
  );
}
