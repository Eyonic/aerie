// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { NotificationsMenu } from '../src/components/Layout';
import { api } from '../src/lib/api';
import { useToasts } from '../src/lib/store';

const note = (id: string, over: any = {}) => ({ id, ts: new Date().toISOString(), title: `Note ${id}`, body: `Body ${id}`, level: 'success', read: false, link: '/requests', ...over });
let list: any[], push: (e: any) => void;
const read = vi.fn();

beforeEach(() => {
  read.mockReset().mockResolvedValue({ ok: true });
  vi.spyOn(api.notifications, 'list').mockImplementation(async () => list);
  vi.spyOn(api.notifications, 'read').mockImplementation(read);
  vi.spyOn(api.notifications, 'subscribe').mockImplementation(on => { push = on; return () => {}; });
  useToasts.setState({ toasts: [] });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const Where = () => <p data-testid="where">{useLocation().pathname}</p>;
const show = async (items: any[]) => {
  list = items;
  await act(async () => { render(<MemoryRouter><NotificationsMenu /><Where /></MemoryRouter>); });
  return screen.getByRole('button', { name: /^Notifications/ });
};

it('opening the list reads the good news, also what is below the fold, but keeps a problem unread', async () => {
  const bell = await show([...Array.from({ length: 10 }, (_, i) => note(`n${i}`)), note('bad', { level: 'error' })]);
  expect(bell.getAttribute('aria-label')).toBe('Notifications, 11 unread');
  list = list.map(n => ({ ...n, read: n.id !== 'bad' }));
  await act(async () => { fireEvent.click(bell); });
  expect(read).toHaveBeenCalledWith(Array.from({ length: 10 }, (_, i) => `n${i}`));
  expect(bell.getAttribute('aria-label')).toBe('Notifications, 1 unread');
  expect(screen.getByText('Note n0').className).toContain('font-semibold'); // still marked as new while open
  expect(screen.getByText('Body n0')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'More notifications' })); });
  expect(screen.getByTestId('where').textContent).toBe('/jobs');
});

it('a tap opens the page even when marking it read fails, and a job without a page opens the job list', async () => {
  read.mockRejectedValue(new Error('offline'));
  const bell = await show([note('bad', { level: 'error' }), note('job', { link: null, category: 'jobs' })]);
  await act(async () => { fireEvent.click(bell); });
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /Note bad/ })); });
  expect(screen.getByTestId('where').textContent).toBe('/requests');
  await act(async () => { fireEvent.click(bell); });
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /Note job/ })); });
  expect(screen.getByTestId('where').textContent).toBe('/jobs');
});

it('a growing upload line updates in place without another message on screen', async () => {
  const bell = await show([]);
  act(() => push({ type: 'notification', ...note('up', { body: 'a.mp4 uploaded' }) }));
  act(() => push({ type: 'notification', update: true, ...note('up', { body: '2 files uploaded' }) }));
  expect(useToasts.getState().toasts).toHaveLength(1);
  expect(bell.getAttribute('aria-label')).toBe('Notifications, 1 unread');
});
