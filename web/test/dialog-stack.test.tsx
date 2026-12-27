// @vitest-environment jsdom
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Modal } from '../src/components/ui';
import { ownsDialogKey } from '../src/lib/dialog-stack';
import { usePlayerDialog } from '../src/lib/player-dialog';

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
});
afterEach(() => { cleanup(); root.remove(); });

// Mirrors the real player: a <body> portal, Escape handled on window (bubble).
function Player({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  usePlayerDialog(ref);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && ownsDialogKey(ref.current, event)) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(<div ref={ref} tabIndex={-1} data-testid="player">player</div>, document.body);
}

function Harness() {
  const [modal, setModal] = useState(true);
  const [player, setPlayer] = useState(false);
  return <>
    <button type="button" onClick={() => setModal(false)}>close-modal-externally</button>
    <button type="button" onClick={() => setPlayer(false)}>close-player-externally</button>
    <button type="button" onClick={() => { setModal(false); setPlayer(false); }}>close-both</button>
    <Modal open={modal} onClose={() => setModal(false)} title="Details">
      <button type="button" onClick={() => setPlayer(true)}>Play</button>
    </Modal>
    {player && <Player onClose={() => setPlayer(false)} />}
  </>;
}

const isInert = (element: Element | null) => !!element && (element.hasAttribute('inert') || element.getAttribute('aria-hidden') === 'true');
const overlay = () => screen.queryByRole('dialog', { hidden: true })?.parentElement || null;
const openBoth = () => {
  render(<Harness />, { container: root });
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(isInert(root)).toBe(true);
  expect(isInert(overlay())).toBe(true);
  expect(isInert(screen.getByTestId('player'))).toBe(false);
};
const expectClean = () => {
  for (const element of Array.from(document.body.children)) expect(isInert(element)).toBe(false);
};

it('makes the background inert for a lone modal and restores it on close', () => {
  render(<Harness />, { container: root });
  expect(isInert(root)).toBe(true);
  expect(isInert(overlay())).toBe(false);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expectClean();
});

it('Escape closes only the player stacked above a modal, then the modal', () => {
  openBoth();
  fireEvent.keyDown(screen.getByTestId('player'), { key: 'Escape' });
  expect(screen.queryByTestId('player')).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(isInert(overlay())).toBe(false);
  expect(isInert(root)).toBe(true);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expectClean();
});

it('restores the app when the modal closes before the player (the old stuck-inert order)', () => {
  openBoth();
  act(() => { (screen.getByText('close-modal-externally') as HTMLButtonElement).click(); });
  expect(isInert(root)).toBe(true);
  expect(isInert(screen.getByTestId('player'))).toBe(false);
  act(() => { (screen.getByText('close-player-externally') as HTMLButtonElement).click(); });
  expectClean();
});

it('restores the app when both dialogs close in the same commit', () => {
  openBoth();
  act(() => { (screen.getByText('close-both') as HTMLButtonElement).click(); });
  expectClean();
});

it('preserves a pre-existing inert/aria-hidden state of background nodes', () => {
  const aside = document.createElement('div');
  aside.setAttribute('aria-hidden', 'true');
  document.body.appendChild(aside);
  openBoth();
  act(() => { (screen.getByText('close-both') as HTMLButtonElement).click(); });
  expect(aside.getAttribute('aria-hidden')).toBe('true');
  expect(isInert(root)).toBe(false);
  aside.remove();
});
