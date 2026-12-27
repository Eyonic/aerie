// @vitest-environment jsdom
// Documents keep every word: file formats survive a round trip and failed saves recover.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter, MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ files: {} as Record<string, any>, docs: {} as Record<string, any>, toast: vi.fn(), drafts: { saved: [] as any[], load: null as any } }));
vi.mock('../src/lib/api', () => ({ api: {
  files: m.files, docs: m.docs,
  ai: { status: async () => ({ available: false }), transcribeStatus: async () => ({ available: false }) },
  settings: { get: async () => ({ preferences: {}, translationCapabilities: null }) },
} }));
vi.mock('../src/lib/store', () => ({ toast: m.toast, useAuth: (pick: (s: any) => unknown) => pick({ user: { id: 7, aiMode: 'disabled' } }) }));
vi.mock('../src/lib/recovery-drafts', () => ({
  saveRecoveryDraft: async (d: any) => { const saved = { ...d, savedAt: new Date().toISOString() }; m.drafts.saved.push(saved); return saved; },
  loadRecoveryDraft: async () => m.drafts.load, clearRecoveryDraftIfContent: async () => true, downloadRecoveryDraft: vi.fn(),
}));
vi.mock('../src/lib/offline-editables', () => ({ getOfflineEditable: async () => null, listOfflineEditables: async () => [] }));

import { sanitizeHtml } from '../src/lib/sanitize-html';
import Documents, { htmlToMarkdown, markdownToHtml, plainTextToHtml, splitFromJoinedList, unwrapNestedBlocks } from '../src/pages/Documents';

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async (path = '/Documents/a.cbxdoc') => {
  render(<MemoryRouter initialEntries={[`/documents?path=${encodeURIComponent(path)}`]}><Documents /></MemoryRouter>);
  await wait(50);
};
const type = (html: string) => { const box = screen.getByRole('textbox'); box.innerHTML = html; fireEvent.input(box); };
const failure = (status: number | undefined, message: string) => Object.assign(new Error(message), { status });

beforeEach(() => {
  vi.useFakeTimers(); m.toast.mockClear(); m.drafts.saved = []; m.drafts.load = null;
  (document as any).execCommand = () => true;
  (document as any).queryCommandState = () => false;
  m.files.content = async (path: string) => ({ path, content: '<p>Hello</p>', revision: 'r1', modifiedAt: '2026-01-01' });
  m.files.saveContent = vi.fn(async () => ({ ok: true, revision: 'r2' }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('text formats', () => {
  it('keeps a plain text file exactly as it was', () => {
    const text = 'Shopping\n- milk\n  - 2 bottles\n\n\n3. bread & "eggs"\n\tTabbed <b>  two  spaces\n**bold** and `code`\n';
    expect(htmlToMarkdown(plainTextToHtml(text), true)).toBe(text);
  });
  it('never loses a character of a plain text line', () => {
    const parts = ['*', '**', '~~', '`', '<u>', '</u>', '[a](b)', ' ', 'x', '&lt;', '"', '  ', '|', '-', '1. '];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 1500; round++) {
      const line = Array.from({ length: 1 + next(9) }, () => parts[next(parts.length)]).join('');
      expect(htmlToMarkdown(sanitizeHtml(plainTextToHtml(`a\n${line}\n\nb`)), true)).toBe(`a\n${line}\n\nb`);
    }
  });
  it('keeps lines that follow each other together in markdown', () => {
    expect(htmlToMarkdown(markdownToHtml('one\ntwo\n\nthree\n'))).toBe('one  \ntwo\n\nthree\n');
    expect(htmlToMarkdown(markdownToHtml('- one\n  goes on\n- two\n'))).toBe('- one goes on\n- two\n');
  });
  it.each([
    ['marks inside code and addresses', 'Use `**a**` and [x](http://a.b/*c*/~~d~~) or [**y**](z)\n'],
    ['a table', '| Name | Age |\n| --- | --- |\n| Ann \\| Bo | 5 |\n'],
    ['nested lists', '- one\n    - inside\n        1. deep\n- two\n'],
    ['tasks', '- [x] done\n- [ ] open\n'],
    ['numbers that go on after a break', '1. one\n\nText\n\n2. two\n'],
    ['a quote of two lines', '> first  \n> second\n'],
    ['code', '```\na\n\n  b\n```\n'],
  ])('keeps %s in a markdown file', (_name, md) => {
    const once = htmlToMarkdown(markdownToHtml(md));
    expect(once.replace(/ +$/gm, '')).toBe(md.replace(/ +$/gm, ''));
    expect(htmlToMarkdown(markdownToHtml(once))).toBe(once);
  });
  it('keeps the numbering of a list through the sanitizer', () => {
    expect(htmlToMarkdown(sanitizeHtml(markdownToHtml('3. three\n4. four\n')))).toBe('3. three\n4. four\n');
  });
  it('does not glue pasted paragraphs together', () => {
    expect(htmlToMarkdown('<div><p>one</p><p>two</p></div>')).toBe('one\n\ntwo\n');
    expect(htmlToMarkdown('<ul><li>a</li><ul><li>b</li></ul></ul>')).toBe('- a\n    - b\n');
    expect(htmlToMarkdown('Loose <b>bold</b> text<p>next</p>')).toBe('Loose **bold** text\n\nnext\n');
  });
});

describe('saving', () => {
  it('tries again by itself after a failed save and warns once', async () => {
    await open();
    m.files.saveContent.mockRejectedValue(failure(502, 'Bad gateway'));
    type('<p>Hello you</p>');
    await wait(1100); await wait(10_000);
    expect(m.files.saveContent).toHaveBeenCalledTimes(2);
    expect(m.toast.mock.calls.filter(call => call[0] === 'Not saved yet')).toHaveLength(1);
    m.files.saveContent.mockResolvedValue({ ok: true, revision: 'r2' });
    await wait(10_000);
    expect(m.files.saveContent).toHaveBeenLastCalledWith('/Documents/a.cbxdoc', '<p>Hello you</p>', 'r1');
    await wait(30_000);
    expect(m.files.saveContent).toHaveBeenCalledTimes(3);
  });
  it('does not call its own save another device when only the answer got lost', async () => {
    await open();
    m.files.saveContent.mockRejectedValueOnce(failure(undefined, 'Failed to fetch')).mockRejectedValueOnce(failure(409, 'revision_conflict'));
    type('<p>One</p>'); await wait(1100);
    m.files.content = async (path: string) => ({ path, content: '<p>One</p>', revision: 'r5' });
    type('<p>One two</p>'); await wait(1100);
    expect(screen.queryByText('Keep my draft')).toBeNull();
    expect(m.files.saveContent).toHaveBeenLastCalledWith('/Documents/a.cbxdoc', '<p>One two</p>', 'r5');
  });
  it('saves at once when the page goes to the background', async () => {
    await open(); type('<p>Bye</p>');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    fireEvent(document, new Event('visibilitychange'));
    delete (document as any).visibilityState;
    await wait(0);
    expect(m.files.saveContent).toHaveBeenCalledTimes(1);
  });
  it('keeps words typed while a conflicting save was under way', async () => {
    await open();
    let reject!: (error: Error) => void;
    m.files.saveContent.mockImplementationOnce(() => new Promise((_ok, no) => { reject = no; }));
    type('<p>One</p>'); await wait(1100);
    type('<p>One two</p>');
    await act(async () => { reject(failure(409, 'revision_conflict')); });
    await wait(0);
    expect(m.drafts.saved.at(-1).content).toBe('<p>One two</p>');
    fireEvent.click(screen.getByText('Keep my draft')); await wait(0);
    expect(m.files.saveContent).toHaveBeenLastCalledWith('/Documents/a.cbxdoc', '<p>One two</p>', 'r1');
  });
  it('does not rewrite a file that was only opened', async () => {
    await open('/Documents/list.txt');
    fireEvent.click(screen.getByLabelText('Save')); await wait(0);
    expect(m.files.saveContent).not.toHaveBeenCalled();
  });
});

it('does not call a document missing when the server is away', async () => {
  const content = m.files.content;
  m.drafts.load = { content: '<p>Draft</p>', revision: 'r1', savedAt: '2026-01-02' };
  m.files.content = async () => { throw failure(undefined, 'Failed to fetch'); };
  await open();
  expect(screen.queryByText('Document not found')).toBeNull();
  expect(screen.getByText(/changes you made are kept on this device/)).toBeTruthy();
  m.files.content = content;
  fireEvent.click(screen.getByText('Try again')); await wait(50);
  expect(screen.getByRole('textbox').innerHTML).toBe('<p>Draft</p>');
});

it('gives every pasted picture its own file', async () => {
  const names: string[] = [];
  m.files.upload = async (_dir: string, files: File[]) => { names.push(files[0].name); return { saved: [`/Documents/${files[0].name}`] }; };
  m.files.rawUrl = (path: string) => `/raw?path=${path}`;
  await open();
  for (let i = 0; i < 2; i++) {
    const files = [new File(['x'], 'image.png', { type: 'image/png' })];
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { getData: () => '', files } });
    await wait(5);
  }
  expect(names).toHaveLength(2);
  expect(names[0]).toMatch(/^image \d+\.png$/);
  expect(names[1]).not.toBe(names[0]);
});

describe('lists as Chrome leaves them', () => {
  const editor = (html: string) => { const box = document.createElement('div'); box.innerHTML = html; document.body.replaceChildren(box); return box; };
  it('puts a list and the line below it beside each other before a table goes in', () => {
    const box = editor('');
    const outer = document.createElement('p');
    outer.innerHTML = 'loose<ul><li>milk</li></ul>';
    const line = document.createElement('p'); line.innerHTML = '<br>'; outer.append(line); box.append(outer);
    window.getSelection()!.collapse(line, 0);
    unwrapNestedBlocks(box);
    expect(box.innerHTML).toBe('<p>loose</p><ul><li>milk</li></ul><p><br></p>');
    expect(window.getSelection()!.anchorNode).toBe(line);
  });
  it('gives a new checklist its own list and leaves the bullets around it alone', () => {
    const box = editor('<ul class="cbx-tasklist"><li>milk</li><li>todo</li><li>eggs</li></ul>');
    const [milk, todo, eggs] = Array.from(box.querySelectorAll('li'));
    splitFromJoinedList(todo.parentElement!, new Map([[milk, false], [eggs, false]]));
    expect(box.innerHTML).toBe('<ul><li>milk</li></ul><ul class="cbx-tasklist"><li>todo</li></ul><ul><li>eggs</li></ul>');
  });
  it('goes on in the checklist above', () => {
    const box = editor('<ul class="cbx-tasklist"><li>a</li><li>b</li></ul>');
    splitFromJoinedList(box.querySelector('ul')!, new Map([[box.querySelector('li')!, true]]));
    expect(box.querySelectorAll('ul')).toHaveLength(1);
  });
});

it('goes back to the list after a rename, not to the old name', async () => {
  vi.useRealTimers();
  const pause = (ms: number) => act(async () => { await new Promise(done => setTimeout(done, ms)); });
  m.docs.list = async () => [];
  m.files.rename = async () => ({ path: '/Documents/b.cbxdoc' });
  window.history.replaceState(null, '', '/documents');
  window.history.pushState(null, '', '/documents?path=%2FDocuments%2Fa.cbxdoc');
  render(<BrowserRouter><Documents /></BrowserRouter>);
  await pause(50);
  fireEvent.click(screen.getAllByTitle('More')[0]); await pause(20);
  fireEvent.click(screen.getByText('Rename')); await pause(300);
  fireEvent.change(screen.getByDisplayValue(/^a/), { target: { value: 'b' } });
  fireEvent.click(screen.getAllByRole('button', { name: /Rename/ }).at(-1)!);
  await waitFor(() => expect(window.location.search).toContain('b.cbxdoc'));
  await act(async () => { window.history.back(); await new Promise(done => setTimeout(done, 100)); });
  expect(window.location.search).toBe('');
});
