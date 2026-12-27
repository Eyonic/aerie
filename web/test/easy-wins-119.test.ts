import { describe, expect, it } from 'vitest';
import { addStudioRecent, readStudioRecents, rememberStudioFile, forgetStudioFile } from '../src/lib/studio-recent';
import { guardedLinkTarget } from '../src/lib/leave-guard';
import { plural } from '../src/lib/utils';
import { currentLocale, translate } from '../src/lib/i18n';
import { flattenMemories, localDateKey, yearsAgoLabel } from '../src/components/OnThisDay';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; }, clear: () => map.clear(), key: i => [...map.keys()][i] ?? null,
    getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, String(v)); }, removeItem: k => { map.delete(k); },
  };
}

describe('studio recent files', () => {
  it('keeps the newest first, de-duplicated, per account', () => {
    const storage = memoryStorage();
    rememberStudioFile(7, { path: '/a.png', name: 'a.png', appId: 'photocraft', at: 1 }, storage);
    rememberStudioFile(7, { path: '/b.svg', name: 'b.svg', appId: 'vectorcraft', at: 2 }, storage);
    rememberStudioFile(7, { path: '/a.png', name: 'a.png', appId: 'photocraft', at: 3, saved: true }, storage);
    expect(readStudioRecents(7, storage).map(r => [r.path, r.saved ?? false])).toEqual([['/a.png', true], ['/b.svg', false]]);
    expect(readStudioRecents(8, storage)).toEqual([]);
    expect(forgetStudioFile(7, '/a.png', storage).map(r => r.path)).toEqual(['/b.svg']);
    expect(readStudioRecents(undefined, storage)).toEqual([]);
  });

  it('caps the list and drops malformed entries', () => {
    let list: any[] = [];
    for (let i = 0; i < 20; i++) list = addStudioRecent(list, { path: `/f${i}`, name: `f${i}`, appId: 'pdfcraft', at: i });
    expect(list).toHaveLength(12);
    expect(list[0].path).toBe('/f19');
    const storage = memoryStorage();
    rememberStudioFile(3, { path: '/ok', name: 'ok', appId: 'soundcraft' }, storage);
    const key = [...Array(storage.length).keys()].map(i => storage.key(i)!)[0];
    storage.setItem(key, JSON.stringify([{ path: 'relative', name: 'x', appId: 'a', at: 1 }, { path: '/ok', name: 'ok', appId: 'soundcraft', at: 1 }, null]));
    expect(readStudioRecents(3, storage).map(r => r.path)).toEqual(['/ok']);
  });
});

describe('leave guard link detection', () => {
  const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
  const a = (href: string, attrs: Record<string, string> = {}) => ({ href, target: attrs.target, hasAttribute: (n: string) => n in attrs });
  it('intercepts plain clicks on in-app links that leave the page', () => {
    expect(guardedLinkTarget(click, a('https://aerie.test/files?path=%2F'), 'https://aerie.test', '/studio/photocraft')).toBe('/files?path=%2F');
    expect(guardedLinkTarget(click, a('https://aerie.test/studio'), 'https://aerie.test', '/studio/photocraft')).toBe('/studio');
  });
  it('lets everything else through', () => {
    expect(guardedLinkTarget(click, a('https://elsewhere.test/'), 'https://aerie.test', '/studio/x')).toBeNull();
    expect(guardedLinkTarget({ ...click, ctrlKey: true }, a('https://aerie.test/files'), 'https://aerie.test', '/studio/x')).toBeNull();
    expect(guardedLinkTarget(click, a('https://aerie.test/files', { target: '_blank' }), 'https://aerie.test', '/studio/x')).toBeNull();
    expect(guardedLinkTarget(click, a('https://aerie.test/f.png', { download: '' }), 'https://aerie.test', '/studio/x')).toBeNull();
    expect(guardedLinkTarget(click, a('https://aerie.test/studio/x'), 'https://aerie.test', '/studio/x')).toBeNull();
    expect(guardedLinkTarget({ ...click, defaultPrevented: true }, a('https://aerie.test/files'), 'https://aerie.test', '/studio/x')).toBeNull();
    expect(guardedLinkTarget(click, null, 'https://aerie.test', '/studio/x')).toBeNull();
  });
});

describe('small helpers', () => {
  it('pluralises', () => {
    expect(plural(1, 'item')).toBe('1 item');
    expect(plural(0, 'item')).toBe('0 items');
    expect(plural(3, 'book')).toBe('3 books');
    expect(plural(2, 'child', 'children')).toBe('2 children');
  });
  it('formats with the Dutch locale only when Nederlands is chosen', () => {
    expect(currentLocale('nl')).toBe('nl-NL');
    expect(currentLocale('en')).toBeUndefined();
    expect(translate('Action Centre', 'nl')).toBe('Actiecentrum');
    expect(translate('Action Centre', 'en')).toBe('Action Centre');
  });
  it('memories helpers', () => {
    expect(localDateKey(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05');
    expect(yearsAgoLabel(1, 'en')).toBe('1 year ago');
    expect(yearsAgoLabel(3, 'nl')).toBe('3 jaar geleden');
    const photo = (path: string) => ({ path, takenAt: null, width: null, height: null, size: 0, camera: null, lat: null, lon: null, favorite: false });
    expect(flattenMemories({ date: '2026-10-19', exact: true, groups: [
      { year: 2025, yearsAgo: 1, items: [photo('a')] }, { year: 2020, yearsAgo: 6, items: [photo('b'), photo('c')] },
    ] }).map(p => p.path)).toEqual(['a', 'b', 'c']);
    expect(flattenMemories(null)).toEqual([]);
  });
});
