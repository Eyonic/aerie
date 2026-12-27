import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

class TestOutboundError extends Error {
  constructor(readonly code: string, readonly upstreamStatus?: number) { super(code); }
}

const response = (body: any, status = 200) => ({
  url: 'http://jellyfin.invalid/', status, statusText: '', headers: new Headers(), body,
});

const outboundJson = async (value: string | URL) => {
  const url = String(value);
  if (/\/Users\/?(?:\?|$)/.test(url)) return response([{ Id: 'user-1' }]);
  if (url.includes('/Items/missing')) throw new TestOutboundError('upstream_status', 404);
  if (url.includes('/Items/broken')) throw new TestOutboundError('upstream_status', 500);
  if (url.includes('/Items/offline')) throw new TestOutboundError('timeout');
  if (url.includes('/Items/not-a-guid')) throw new TestOutboundError('upstream_status', 400);
  if (url.includes('/Items/unknown')) throw new TestOutboundError('upstream_status', 500);
  if (url.includes('Ids=unknown')) return response({ Items: [], TotalRecordCount: 0 });
  return response({ Id: 'ok', Type: 'Movie', Name: 'Available' });
};

mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { jellyfin: { url: 'http://jellyfin.invalid', apiKey: 'secret' } } },
});
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, {
  namedExports: {
    OutboundHttpError: TestOutboundError,
    outboundJson,
    outboundVoid: async () => response(undefined, 204),
  },
});

const jellyfin = await import('../src/services/jellyfin.js');

test('a stale Jellyfin item becomes a safe, classifiable local 404', async () => {
  await assert.rejects(jellyfin.itemDetail('missing'), (error: any) => {
    assert.ok(error instanceof jellyfin.JellyfinRequestError);
    assert.equal(error.status, 404);
    assert.equal(error.message, 'media_not_found');
    assert.equal(error.upstreamStatus, 404);
    assert.equal(jellyfin.isJellyfinNotFound(error), true);
    assert.equal(error.message.includes('/Users/'), false);
    return true;
  });
  await assert.rejects(jellyfin.castSource('missing'), (error: any) => {
    assert.equal(jellyfin.isJellyfinNotFound(error), true);
    return true;
  });
});

test('upstream and network failures become a safe unavailable response', async () => {
  for (const id of ['broken', 'offline']) {
    await assert.rejects(jellyfin.itemDetail(id), (error: any) => {
      assert.ok(error instanceof jellyfin.JellyfinRequestError);
      assert.equal(error.status, 503);
      assert.equal(error.message, 'jellyfin_unavailable');
      assert.equal(jellyfin.isJellyfinNotFound(error), false);
      return true;
    });
  }
});

test('Jellyfin 400 (malformed id) and a confirmed-unknown 500 become 404 without enabling progress cleanup', async () => {
  for (const [id, upstream] of [['not-a-guid', 400], ['unknown', 500]] as const) {
    await assert.rejects(jellyfin.itemDetail(id), (error: any) => {
      assert.ok(error instanceof jellyfin.JellyfinRequestError);
      assert.equal(error.status, 404);
      assert.equal(error.message, 'media_not_found');
      assert.equal(error.upstreamStatus, upstream);
      // Only a genuine upstream 404 may delete a user's progress rows.
      assert.equal(jellyfin.isJellyfinNotFound(error), false);
      return true;
    });
  }
});

test('subtitle URLs reject path-redirecting source ids and non-integer indexes', () => {
  assert.equal(jellyfin.validSubtitleSource('item1', 'src-1', 3), true);
  for (const bad of [['item1', '../../System/Info', 3], ['item1', 'src?x=1', 3], ['../x', 'src', 3], ['item1', 'src', 1.5], ['item1', 'src', -1], ['item1', 'src', Number.NaN]] as const) {
    assert.equal(jellyfin.validSubtitleSource(bad[0], bad[1], bad[2]), false);
    assert.throws(() => jellyfin.directSubtitleUrl(bad[0], bad[1], bad[2]));
  }
  assert.match(jellyfin.directSubtitleUrl('item1', 'src-1', 3), /\/Videos\/item1\/src-1\/Subtitles\/3\/0\/Stream\.vtt\?/);
});

test.after(() => mock.reset());
