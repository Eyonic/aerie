import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api', () => ({ api: {} }));

import { entryLink } from '../src/pages/History';

describe('history row links', () => {
  it('lead to the title in its own section; an episode opens inside its series', () => {
    expect(entryLink({ kind: 'movie', itemId: 'abc' })).toBe('/movies?item=abc');
    expect(entryLink({ kind: 'episode', itemId: 'ep 1' })).toBe('/tv?item=ep%201');
    expect(entryLink({ kind: 'music', itemId: 'm1' })).toBe('/music?item=m1');
    expect(entryLink({ kind: 'audiobook', itemId: 'b1' })).toBe('/audiobooks?item=b1');
  });

  it('kinds without a deep-linkable page stay plain rows', () => {
    expect(entryLink({ kind: 'podcast', itemId: 'p1' })).toBeNull();
    expect(entryLink({ kind: 'video', itemId: 'v1' })).toBeNull();
    expect(entryLink({ kind: 'movie', itemId: '' })).toBeNull();
  });
});
