// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrowserRouter, Link, Route, Routes, useNavigate, useSearchParams } from 'react-router-dom';
import { Menu, Modal, Toaster } from '../src/components/ui';
import { useBackToClose } from '../src/lib/back-close';
import { useLeaveGuard } from '../src/lib/leave-guard';
import { usePageScroll } from '../src/lib/page-scroll';
import { toast, useToasts } from '../src/lib/store';

const settle = (ms = 40) => act(() => new Promise<void>(resolve => setTimeout(resolve, ms)));
const back = async () => { window.history.back(); await settle(); };
const at = () => window.location.pathname + window.location.search;

function List() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState(false);
  return <>
    <h1>List {params.get('sort') || 'name'}</h1>
    <Menu trigger={<button type="button">Sort</button>} items={[
      { label: 'By date', onClick: () => setParams({ sort: 'date' }, { replace: true }) },
      { label: 'Go to other', onClick: () => navigate('/other') },
      { label: 'Details', onClick: () => setDialog(true) },
      { label: 'Details later', onClick: () => { setTimeout(() => setDialog(true), 3); } },
      { label: 'By size later', onClick: () => { setTimeout(() => setParams({ sort: 'size' }, { replace: true }), 3); } },
    ]} />
    <Modal open={dialog} onClose={() => setDialog(false)} title="Details">Text</Modal>
  </>;
}

/** A Studio editor with unsaved work and its file dialog, under a menu drawer with links. */
function Editor() {
  const [drawer, setDrawer] = useState(false);
  useLeaveGuard(true, 'Leave?', () => true);
  useBackToClose(true, () => {});
  useBackToClose(drawer, () => setDrawer(false), true);
  return <><h1>Editor</h1><button type="button" onClick={() => setDrawer(true)}>Menu</button>{drawer && <Link to="/other">drawer link</Link>}</>;
}

function Shell() {
  usePageScroll();
  return <><Link to="/list">to list</Link><Link to="/other">to other</Link><Link to="/editor">to editor</Link>
    <main id="main-content"><Routes>
      <Route path="/start" element={<h1>Start</h1>} /><Route path="/list" element={<List />} /><Route path="/other" element={<h1>Other</h1>} /><Route path="/editor" element={<Editor />} />
    </Routes></main></>;
}

beforeEach(async () => {
  window.history.pushState(null, '', '/start');
  render(<BrowserRouter><Shell /></BrowserRouter>);
  fireEvent.click(screen.getByText('to list'));
});
afterEach(async () => { cleanup(); useToasts.setState({ toasts: [] }); await settle(250); });

it('Back closes an open menu and stays on the page', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  await back();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(at()).toBe('/list');
  await back();
  expect(at()).toBe('/start');
});

it('a menu choice that replaces the address leaves no extra Back step', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'By date' }));
  await settle();
  expect(at()).toBe('/list?sort=date');
  expect(screen.getByRole('heading', { name: 'List date' })).toBeTruthy();
  await back();
  expect(at()).toBe('/start');
});

it('leaving an open editor through the menu ends on the chosen page', async () => {
  fireEvent.click(screen.getByText('to editor'));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
  await settle();
  fireEvent.click(screen.getByText('drawer link'));
  await settle(300);
  expect(at()).toBe('/other');
  expect(screen.getByRole('heading', { name: 'Other' })).toBeTruthy();
});

it('a menu choice that opens a page is undone by one Back', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Go to other' }));
  await settle();
  expect(at()).toBe('/other');
  await back(); await settle();
  expect(at()).toBe('/list');
  await back();
  expect(at()).toBe('/start');
});

it('a menu choice that opens a dialog keeps it open; Back then closes only the dialog', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Details' }));
  await settle();
  expect(screen.getByRole('dialog')).toBeTruthy();
  await back();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(at()).toBe('/list');
});

it('a dialog that opens just after the menu closed stays open', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Details later' }));
  await settle(300);
  expect(screen.getByRole('dialog')).toBeTruthy();
  await back();
  expect(screen.queryByRole('dialog')).toBeNull();
  await back();
  expect(at()).toBe('/start');
});

it('an address replaced just after the menu closed leaves no extra Back step', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'By size later' }));
  await settle(300);
  expect(at()).toBe('/list?sort=size');
  await back();
  expect(at()).toBe('/start');
});

it('closing a menu without a choice leaves no extra Back step', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  fireEvent.click(screen.getByRole('button', { name: 'Sort' }));
  await settle(300);
  await back();
  expect(at()).toBe('/start');
});

it('a new page starts at the top and Back returns to the old position once the content is there', async () => {
  const main = document.getElementById('main-content')!;
  let height = 2000;
  Object.defineProperty(main, 'scrollHeight', { configurable: true, get: () => height });
  main.scrollTop = 700;
  fireEvent.scroll(main);
  fireEvent.click(screen.getByText('to other'));
  expect(main.scrollTop).toBe(0);
  height = 100;
  await back();
  expect(at()).toBe('/list');
  expect(main.scrollTop).toBe(0);
  height = 2000;
  await settle(100);
  expect(main.scrollTop).toBe(700);
});

it('scrolling yourself ends the return to the old position', async () => {
  const main = document.getElementById('main-content')!;
  let height = 2000;
  Object.defineProperty(main, 'scrollHeight', { configurable: true, get: () => height });
  main.scrollTop = 700;
  fireEvent.scroll(main);
  fireEvent.click(screen.getByText('to other'));
  height = 100;
  await back();
  fireEvent.touchMove(window);
  height = 2000;
  await settle(100);
  expect(main.scrollTop).toBe(0);
});

it('messages stay readable while a dialog is open', async () => {
  render(<><Toaster /><Modal open onClose={vi.fn()} title="Rename">Text</Modal></>);
  act(() => toast('Could not rename', 'error'));
  const message = screen.getByRole('alert');
  expect(message.closest('[inert]')).toBeNull();
  expect(message.closest('[aria-hidden="true"]')).toBeNull();
});
