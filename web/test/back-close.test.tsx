// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Modal } from '../src/components/ui';
import { onBackLayerEntry, pushBackLayer, useBackToClose } from '../src/lib/back-close';

afterEach(async () => { cleanup(); await settle(); });

// jsdom traverses history asynchronously, like a browser.
const settle = (ms = 30) => act(() => new Promise<void>(resolve => setTimeout(resolve, ms)));
const back = async () => { window.history.back(); await settle(); };
const layerIds = (): string[] => (window.history.state as { aerieBack?: string[] } | null)?.aerieBack || [];

function Layer({ name, onClose }: { name: string; onClose: () => void }) {
  useBackToClose(true, onClose);
  return <div data-testid={name}>{name}</div>;
}

function Harness({ dismissible = true, backCloses = true }: { dismissible?: boolean; backCloses?: boolean }) {
  const [modal, setModal] = useState(true);
  const [player, setPlayer] = useState(false);
  return <>
    <Modal open={modal} onClose={() => setModal(false)} title="Details" dismissible={dismissible} backCloses={backCloses}>
      <button type="button" onClick={() => setPlayer(true)}>Play</button>
      <button type="button" onClick={() => setModal(false)}>Done</button>
    </Modal>
    {player && <Layer name="player" onClose={() => setPlayer(false)} />}
  </>;
}

it('closes only the topmost layer per Back press', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(layerIds()).toHaveLength(2);

  await back();
  expect(screen.queryByTestId('player')).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();

  await back();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(layerIds()).toHaveLength(0);
});

it('pops its own entry when the layer is closed by its button, keeping history balanced', async () => {
  render(<Harness />);
  const open = window.history.length; // (forward entries of earlier tests were truncated by this push)
  expect(onBackLayerEntry()).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await settle();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(onBackLayerEntry()).toBe(false);

  // Reopening reuses the freed slot instead of growing the stack.
  cleanup();
  render(<Harness />);
  expect(window.history.length).toBe(open);
});

it('never undoes a navigation made by the handler that closed the layer', async () => {
  const release = pushBackLayer(() => {});
  // "Close and go to X": the router pushes synchronously, then the layer unmounts.
  window.history.pushState({ idx: 9 }, '', '/next-page');
  release();
  await settle();
  expect(window.location.pathname).toBe('/next-page');
  window.history.replaceState(null, '', '/');
});

it('a layer that opens while another is still releasing reuses its history entry', async () => {
  const releaseFirst = pushBackLayer(() => {});
  const open = window.history.length;
  releaseFirst();
  let closed = false;
  const releaseSecond = pushBackLayer(() => { closed = true; });
  expect(window.history.length).toBe(open);
  await settle();
  expect(closed).toBe(false); // the first layer's deferred back() was cancelled
  expect(layerIds()).toHaveLength(1);
  releaseSecond();
  await settle();
});

it('keeps the router state on its own entry (react-router reads idx/key from history.state)', async () => {
  window.history.replaceState({ idx: 4, key: 'abc', usr: { aerieDetail: true } }, '');
  const release = pushBackLayer(() => {});
  expect(window.history.state).toMatchObject({ idx: 4, key: 'abc', usr: { aerieDetail: true } });
  release();
  await settle();
  expect(window.history.state).toMatchObject({ idx: 4, key: 'abc' });
  expect(layerIds()).toHaveLength(0);
  window.history.replaceState(null, '');
});

it('a non-dismissible modal swallows Back the way it swallows Escape', async () => {
  const view = render(<Harness dismissible={false} />);
  await back();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(layerIds()).toHaveLength(1); // re-armed for the next press
  view.unmount();
  await settle();
});

it('backCloses={false} leaves history alone (the page keeps the dialog in the URL)', async () => {
  const before = window.history.length;
  render(<Harness backCloses={false} />);
  expect(window.history.length).toBe(before);
  expect(onBackLayerEntry()).toBe(false);
});

it('skips the leftover entry of a layer that closed out of order', async () => {
  window.history.pushState(null, '', '/base');
  const releaseLower = pushBackLayer(() => {});
  let upperClosed = false;
  const releaseUpper = pushBackLayer(() => { upperClosed = true; });
  releaseLower(); // closed underneath the upper layer: its entry cannot be popped yet
  await settle();
  await back(); // closes the upper layer, lands on the dead lower entry, keeps going
  await settle();
  expect(upperClosed).toBe(true);
  expect(onBackLayerEntry()).toBe(false);
  expect(window.location.pathname).toBe('/base');
  releaseUpper();
  window.history.replaceState(null, '', '/');
});
