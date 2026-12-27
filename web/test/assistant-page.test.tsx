// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

const agent = vi.fn();
const status = vi.fn();
vi.mock('../src/lib/api', () => ({ api: { ai: { agent: (...args: any[]) => agent(...args), status: () => status() }, media: { streamUrl: () => '' } } }));
vi.mock('../src/lib/store', () => ({ useAuth: () => ({ user: { id: 7, displayName: 'Ada', aiMode: 'local_only' } }), usePlayerControls: () => ({}), toast: vi.fn() }));

import Assistant from '../src/pages/Assistant';

const Where = () => { const l = useLocation(); return <p data-testid="where">{l.pathname + l.search}</p>; };
const open = () => render(<MemoryRouter initialEntries={['/assistant']}><Where /><Routes><Route path="/assistant" element={<Assistant />} /><Route path="*" element={null} /></Routes></MemoryRouter>);
const ask = (text: string) => {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
};
const answers = (...events: any[]) => async (_messages: any, onEvent: (e: any) => void) => { events.forEach(onEvent); };

beforeEach(() => { sessionStorage.clear(); agent.mockReset(); status.mockReset(); status.mockResolvedValue({ available: true, provider: 'Local', external: false, consentRequired: false, models: [] }); });
afterEach(cleanup);

it('keeps the part that arrived when the connection drops, and does not send its own error note back', async () => {
  agent.mockImplementationOnce(async (_m: any, onEvent: any) => { onEvent({ type: 'text', content: 'The first half of the answer' }); throw new TypeError('Failed to fetch'); });
  open(); ask('Tell me');
  await screen.findByText(/connection was lost/i);
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(screen.getByText('The first half of the answer')).toBeTruthy();
  expect(screen.getByText(/connection was lost/i)).toBeTruthy();
  agent.mockImplementationOnce(answers({ type: 'text', content: 'Fine now' }, { type: 'done' }));
  fireEvent.click(screen.getByRole('button', { name: /try again/i }));
  await screen.findByText('Fine now');
  await waitFor(() => screen.getByRole('button', { name: /regenerate/i }));
  agent.mockImplementationOnce(answers({ type: 'error', error: 'ai_unavailable' }, { type: 'done' }));
  ask('More');
  await screen.findByText(/not available right now/i);
  agent.mockImplementationOnce(answers({ type: 'text', content: 'ok' }, { type: 'done' }));
  ask('Again');
  await screen.findByText('ok');
  expect(agent.mock.calls.at(-1)![0].map((m: any) => m.content)).toEqual(['Tell me', 'Fine now', 'More', 'Again']);
});

it('says so when only steps ran and no answer was written', async () => {
  agent.mockImplementationOnce(answers({ type: 'tool', name: 'read_document', args: {} }, { type: 'tool_result', name: 'read_document', result: { error: 'Error: feature_disabled' } }, { type: 'done' }));
  open(); ask('Read it');
  await screen.findByText(/not available right now/i);
  expect(screen.getByText('This part is turned off for your account.')).toBeTruthy();
  expect(screen.queryByText('Read document')).toBeNull();
});

it('stop ends the run at once, drops the unfinished step and keeps the question', async () => {
  let signal: AbortSignal | undefined;
  agent.mockImplementationOnce((_m: any, onEvent: any, options: any) => { signal = options.signal; onEvent({ type: 'tool', name: 'largest_files', args: {} }); return new Promise(() => {}); });
  open(); ask('Largest?');
  await screen.findByText('Finding your largest files');
  expect(sessionStorage.getItem('aerie.assistant.chat.v1:user-7')).toContain('Largest?');
  fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByText(/largest files/i)).toBeNull();
  expect(screen.getByText('Largest?')).toBeTruthy();
  expect(screen.getByRole('button', { name: /try again/i })).toBeTruthy();
});

it('shows headings and safe links, and opens the film itself from a list', async () => {
  agent.mockImplementationOnce(answers({ type: 'tool', name: 'list_media', args: { kind: 'movies' } }, { type: 'tool_result', name: 'list_media', result: { items: [{ id: 'abc', name: 'Alien', year: 1979 }] } },
    { type: 'text', content: '## Films\nSee [the site](https://example.com/a) or [bad](javascript:alert)' }, { type: 'done' }));
  open(); ask('Films?');
  const link = await screen.findByRole('link', { name: 'the site' });
  expect(link.getAttribute('rel')).toContain('noopener');
  expect(screen.getByRole('heading', { name: 'Films' })).toBeTruthy();
  await waitFor(() => screen.getByText(/\[bad\]/));
  expect(screen.getAllByRole('link')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: /alien/i }));
  expect(screen.getByTestId('where').textContent).toBe('/movies?item=abc');
});

it('says in plain words that the AI does not answer', async () => {
  status.mockRejectedValue(new Error('x'));
  open();
  expect(await screen.findByText(/AI does not answer at the moment/i)).toBeTruthy();
  expect(screen.queryByText(/checking/i)).toBeNull();
  status.mockResolvedValue({ available: true, provider: 'Local', external: false, consentRequired: false, models: [] });
  agent.mockImplementationOnce(answers({ type: 'text', content: '## C#\n[film](https://example.com/Alien_(film))' }, { type: 'done' }));
  ask('Hi');
  expect(await screen.findByRole('heading', { name: 'C#' })).toBeTruthy();
  expect((await screen.findByRole('link', { name: 'film' })).getAttribute('href')).toBe('https://example.com/Alien_(film)');
  await waitFor(() => expect(screen.queryByText(/AI does not answer/i)).toBeNull());
});
