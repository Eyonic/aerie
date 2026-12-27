// @vitest-environment jsdom
import { expect, it } from 'vitest';

// jsdom traverses history asynchronously, like a browser.
const settle = (ms = 30) => new Promise<void>(resolve => setTimeout(resolve, ms));

it('skips a leftover layer entry reached via Forward before any layer has opened (fresh page load)', async () => {
  window.history.pushState({ marker: 'base' }, '', '/base');
  // What a previous page life left behind: a same-URL entry owned by a layer that no longer exists.
  window.history.pushState({ marker: 'leftover', aerieBack: ['gone-1'] }, '', '/base');
  window.history.back();
  await settle();
  expect((window.history.state as { marker: string }).marker).toBe('base');

  await import('../src/lib/back-close'); // module load only — no pushBackLayer call
  window.history.forward();
  await settle(60);
  expect((window.history.state as { marker: string }).marker).toBe('base');
  window.history.replaceState(null, '', '/');
});
