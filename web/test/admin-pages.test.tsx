// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
const mocks = vi.hoisted(() => ({
  toast: vi.fn(), role: { value: 'admin' },
  health: vi.fn(), services: vi.fn(), transcoding: vi.fn(), alerts: vi.fn(), saveAlerts: vi.fn(),
  jobs: vi.fn(), notes: vi.fn(), read: vi.fn(), conflicts: vi.fn(),
  tasks: vi.fn(),
  scanStatus: vi.fn(), startScan: vi.fn(), search: vi.fn(), metadata: vi.fn(), segments: vi.fn(), saveMetadata: vi.fn(), saveSegments: vi.fn(),
}));
vi.mock('../src/lib/api', () => ({ api: {
  monitoring: mocks, media: mocks, automations: { list: mocks.tasks },
  jobs: { list: mocks.jobs }, notifications: { list: mocks.notes, read: mocks.read }, sync: { conflicts: mocks.conflicts },
} }));
vi.mock('../src/lib/store', () => {
  const state = () => ({ user: { id: 1, role: mocks.role.value, features: {} } });
  return { useAuth: (pick?: any) => pick ? pick(state()) : state(), toast: mocks.toast };
});
vi.mock('../src/components/AudiobookLibraryCheck', () => ({ default: () => null }));
import Monitoring from '../src/pages/Monitoring';
import Jobs from '../src/pages/Jobs';
import Automations from '../src/pages/Automations';
import LibraryTools from '../src/pages/LibraryTools';

const settings = { enabled: true, storagePct: 90, cpuPct: 95, memoryPct: 95 };
const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); mocks.role.value = 'admin';
  mocks.health.mockResolvedValue({ cpuPct: 10, memUsedGb: 1, memTotalGb: 2, storageUsedTb: 1, storageTotalTb: 2, uptimeSec: 60, loadAvg: [1, 1, 1] });
  mocks.services.mockResolvedValue([{ key: 'a', name: 'Films', online: true }]);
  mocks.transcoding.mockResolvedValue(null);
  mocks.alerts.mockImplementation(async () => ({ settings: { ...settings }, events: [] }));
  mocks.saveAlerts.mockResolvedValue({ ok: true });
  mocks.jobs.mockResolvedValue({ items: [] }); mocks.notes.mockResolvedValue([]); mocks.conflicts.mockResolvedValue({ items: [] });
  mocks.scanStatus.mockResolvedValue({ configured: true, libraries: [] });
  mocks.segments.mockResolvedValue({ segments: [] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('a refresh does not overwrite an alert limit while it is being typed', async () => {
  render(<Monitoring />); await wait();
  const input = screen.getByLabelText(/Storage threshold/) as HTMLInputElement;
  fireEvent.change(input, { target: { value: '8' } });
  await wait(5000);
  expect(mocks.alerts).toHaveBeenCalledTimes(2);
  expect(input.value).toBe('8');
  fireEvent.change(input, { target: { value: '80' } });
  fireEvent.blur(input); await wait();
  expect(mocks.saveAlerts).toHaveBeenCalledWith({ storagePct: 80 });
  expect(input.value).toBe('80');
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.blur(input); await wait();
  expect(mocks.saveAlerts).toHaveBeenCalledTimes(1);
  expect(input.value).toBe('80');
});

it('an alert switch that could not be saved goes back and says so', async () => {
  mocks.saveAlerts.mockRejectedValue(new Error('offline'));
  render(<Monitoring />); await wait();
  const box = screen.getByRole('checkbox') as HTMLInputElement;
  fireEvent.click(box); await wait();
  expect(box.checked).toBe(true);
  expect(mocks.toast).toHaveBeenCalledWith('Could not save the alert setting', 'error', 'The old value is back. Please try again.');
});

it('services stay visible when the server numbers fail, and a full failure offers a retry', async () => {
  mocks.health.mockRejectedValue(new Error('offline'));
  render(<Monitoring />); await wait();
  expect(screen.getByText('Films')).toBeTruthy();
  cleanup();
  mocks.services.mockRejectedValueOnce(new Error('offline'));
  render(<Monitoring />); await wait();
  expect(screen.getByText('Could not load the server status')).toBeTruthy();
  fireEvent.click(screen.getByText('Try again')); await wait();
  expect(screen.getByText('Films')).toBeTruthy();
});

it('a failed first load of the Action Centre does not claim that all is well', async () => {
  mocks.jobs.mockRejectedValueOnce(new Error('offline'));
  render(<MemoryRouter><Jobs /></MemoryRouter>); await wait();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByText('Nothing needs your attention')).toBeNull();
  await wait(5000);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('Nothing needs your attention')).toBeTruthy();
});

it('job error codes are shown as words', async () => {
  mocks.jobs.mockResolvedValue({ items: [{ id: 'j', type: 'music', status: 'error', error: 'music_generation_failed', progress: 0, createdAt: '2026-12-01 10:00:00' }] });
  render(<MemoryRouter><Jobs /></MemoryRouter>); await wait();
  expect(screen.getByText('Music generation failed.')).toBeTruthy();
});

it('system tasks can be loaded again after an error', async () => {
  mocks.tasks.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ id: 'health-alerts', name: 'Alerts', trigger: 't', action: 'a', enabled: true, runCount: 1 }]);
  render(<Automations />); await wait();
  fireEvent.click(screen.getByText('Try again')); await wait();
  expect(screen.getByText('Alerts')).toBeTruthy();
});

const film = (id: string) => ({ id, name: `Film ${id}`, type: 'Movie' });
const details = (id: string) => ({ name: `Details ${id}`, sortName: '', overview: '', genres: [], path: '' });
async function findFilms() {
  mocks.search.mockResolvedValue([film('1'), film('2')]);
  render(<LibraryTools />); await wait();
  fireEvent.change(screen.getByLabelText('Search the media library'), { target: { value: 'film' } });
  fireEvent.click(screen.getByText('Search')); await wait();
}

it('late details of one film never land in the editor of another', async () => {
  const done: Record<string, (value: any) => void> = {};
  mocks.metadata.mockImplementation((id: string) => new Promise(resolve => { done[id] = resolve; }));
  await findFilms();
  fireEvent.click(screen.getByText('Film 1'));
  fireEvent.click(screen.getByText('Film 2'));
  await act(async () => done['2'](details('2')));
  await act(async () => done['1'](details('1')));
  expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Details 2');
});

it('a wrong skip time is explained instead of being thrown away', async () => {
  mocks.metadata.mockResolvedValue(details('1'));
  await findFilms();
  fireEvent.click(screen.getByText('Film 1')); await wait();
  fireEvent.change(screen.getAllByLabelText('Start (seconds)')[0], { target: { value: '40' } });
  fireEvent.click(screen.getByText('Save')); await wait();
  expect(mocks.saveMetadata).not.toHaveBeenCalled();
  fireEvent.change(screen.getAllByLabelText('End (seconds)')[0], { target: { value: '70' } });
  fireEvent.click(screen.getByText('Save')); await wait();
  expect(mocks.saveSegments).toHaveBeenCalledWith('1', [expect.objectContaining({ kind: 'intro', startSec: 40, endSec: 70 })]);
});

it('a search without a match says so, and members see who the page is for', async () => {
  mocks.search.mockResolvedValue([]);
  render(<LibraryTools />); await wait();
  fireEvent.change(screen.getByLabelText('Search the media library'), { target: { value: 'zzz' } });
  expect(screen.queryByText(/Nothing found/)).toBeNull();
  fireEvent.click(screen.getByText('Search')); await wait();
  expect(screen.getByText('Nothing found for “zzz”')).toBeTruthy();
  cleanup(); mocks.role.value = 'user'; mocks.scanStatus.mockClear();
  render(<LibraryTools />); await wait();
  expect(screen.getByText('For administrators')).toBeTruthy();
  expect(mocks.scanStatus).not.toHaveBeenCalled();
});

it('a slow save does not close the editor of the title opened after it', async () => {
  mocks.metadata.mockImplementation(async (id: string) => details(id));
  let saved!: (value: any) => void;
  mocks.saveMetadata.mockImplementation(() => new Promise(resolve => { saved = resolve; }));
  await findFilms();
  fireEvent.click(screen.getByText('Film 1')); await wait();
  fireEvent.click(screen.getByText('Save')); await wait();
  fireEvent.click(screen.getByText('Cancel')); await wait();
  fireEvent.click(screen.getByText('Film 2')); await wait();
  await act(async () => saved({ ok: true }));
  expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Details 2');
});

it('the details editor asks before typed changes are dropped', async () => {
  mocks.metadata.mockImplementation(async (id: string) => details(id));
  await findFilms();
  fireEvent.click(screen.getByText('Film 1')); await wait();
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Changed' } });
  fireEvent.click(screen.getByText('Cancel')); await wait();
  expect(screen.getByText('Discard your changes?')).toBeTruthy();
  expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Changed');
  fireEvent.click(screen.getByText('Discard')); await wait(500);
  expect(screen.queryByLabelText('Title')).toBeNull();
  fireEvent.click(screen.getByText('Film 2')); await wait();
  fireEvent.click(screen.getByText('Cancel')); await wait(500);
  expect(screen.queryByText('Discard your changes?')).toBeNull();
  expect(screen.queryByLabelText('Title')).toBeNull();
});
