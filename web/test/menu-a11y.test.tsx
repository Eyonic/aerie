// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Menu, Modal } from '../src/components/ui';

afterEach(cleanup);

const setup = () => {
  const first = vi.fn();
  render(<div><Menu trigger={<button type="button" aria-label="Account menu">A</button>}
    items={[{ label: 'Settings', onClick: first }, { divider: true, label: '', onClick: () => {} }, { label: 'Sign out', onClick: () => {} }]} />
    <button type="button">Elsewhere</button></div>);
  return { first, trigger: screen.getByRole('button', { name: 'Account menu' }) };
};

it('exposes menu semantics on the real trigger and focuses the first item when opened', () => {
  const { trigger } = setup();
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('menu')).toBeTruthy();
  expect(screen.getAllByRole('menuitem')).toHaveLength(2);
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Settings' }));
});

it('moves with the arrow keys, closes on Escape and returns focus to the trigger', () => {
  const { trigger } = setup();
  fireEvent.click(trigger);
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Sign out' }));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Settings' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it('closes when focus leaves the menu and still runs the chosen item', () => {
  const { first, trigger } = setup();
  fireEvent.click(trigger);
  act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus());
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
  expect(first).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('menu')).toBeNull();
});

it('a menu in a scrolling list of a dialog floats in that dialog, so the list cannot cut it off', () => {
  const pick = vi.fn(), close = vi.fn();
  render(<Modal open onClose={close} ariaLabel="Album"><div data-testid="list">
    <Menu floatInDialog trigger={<button type="button">Song actions</button>} items={[{ label: 'Play similar', onClick: pick }]} />
  </div></Modal>);
  fireEvent.click(screen.getByRole('button', { name: 'Song actions' }));
  const menu = screen.getByRole('menu'), dialog = screen.getByRole('dialog', { name: 'Album' });
  expect(screen.getByTestId('list').contains(menu)).toBe(false);
  expect(menu.style.position).toBe('fixed');
  expect(dialog.parentElement!.contains(menu)).toBe(true); // outside it the page is inert
  fireEvent.click(screen.getByRole('menuitem', { name: 'Play similar' }));
  expect(pick).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  expect(screen.queryByRole('menu')).toBeNull();
});

it.each([true, false])('Escape closes an open menu before the dialog around it (floating: %s)', floatInDialog => {
  const close = vi.fn();
  render(<Modal open onClose={close} ariaLabel="Album">
    <Menu floatInDialog={floatInDialog} trigger={<button type="button">Song actions</button>} items={[{ label: 'Play similar', onClick: () => {} }]} />
  </Modal>);
  fireEvent.click(screen.getByRole('button', { name: 'Song actions' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
});
