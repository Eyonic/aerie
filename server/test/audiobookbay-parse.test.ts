import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFeed, parseSearch, parseDetail, magnetFor, slugFromLink, decodeEntities } from '../src/services/audiobookbay.js';

// Trimmed from the live AudioBook Bay feed, search page and detail page (2026-10).
const FEED = `<?xml version="1.0"?><rss><channel>
<item>
  <title>Enchanter 7 - Jack Bryce</title>
  <link>https://audiobookbay.lu/abss/enchanter-7-jack-bryce/</link>
  <pubDate>Sun, 18 Oct 2026 23:53:25 +0000</pubDate>
  <category><![CDATA[Adults]]></category>
  <category><![CDATA[Fantasy]]></category>
  <category><![CDATA[LitRPG]]></category>
  <category><![CDATA[English]]></category>
  <description><![CDATA[
Shared by:alacard

Written by Jack Bryce Read by Lewis Alexander, Rozelyn Rader Format: M4B Bitrate: 128 Kbps Unabridged 
After a first year like mine, I need a serious beach episode to recover &#8211; or so I thought [...]<br /><img src="https://m.media-amazon.com/images/I/81iXTvLWaML._SL1500_.jpg" alt="x" width="400" />]]></description>
  <media:thumbnail url="https://m.media-amazon.com/images/I/81iXTvLWaML._SL1500_.jpg"/>
</item>
<item>
  <title>Not a post</title>
  <link>https://audiobookbay.lu/member/</link>
</item>
<item>
  <title>Cover Elsewhere - Some Author</title>
  <link>https://audiobookbay.lu/abss/cover-elsewhere-some-author/</link>
  <description><![CDATA[<img src="https://evil.example/x.jpg" />]]></description>
</item>
</channel></rss>`;

const SEARCH = `<div id="content">
<div class="post"><div class="postTitle"><h2><a href="/abss/dungeon-crawler-carl-season-3-matt-dinniman/" rel="bookmark">Dungeon Crawler Carl - Season 3 (Book 3) - Matt Dinniman</a></h2></div><div class="postInfo">Category: Full Cast&nbsp; LitRPG&nbsp; Sci-Fi&nbsp; <br />Language: English<span style="margin-left:100px;">Keywords: Action&nbsp </span><br /></div><div class="postContent"><div class="center">
<p class="center"><a href="https://audiobookbay.lu/abss/dungeon-crawler-carl-season-3-matt-dinniman/"><img src="https://m.media-amazon.com/images/I/515YeoLJlAL._SL500_.jpg" alt="cover" width="250" /></a></p>
</div>
<p style='text-align:center;'>Posted: 13 Oct 2026<br />Format: <span style='color:#a00;'>M4B</span> / Bitrate: <span style='color:#a00;'>Variable</span><br />File Size: <span style='color:#00f;'>1.48</span> GBs</p>
</div>
<div class='postMeta'><span class='postLink'><a href='https://audiobookbay.lu/abss/other/'>Audiobook Details</a></span></div></div>
</div>`;

const DETAIL = `<div class="postTitle"><h1 itemprop="name">Enchanter 7 - Jack Bryce</h1></div>
<table class="torrent_info">
<tr><td>Tracker:</td><td>udp://tracker.torrent.eu.org:451/announce</td></tr>
<tr><td>Tracker:</td><td>http://tracker.bt4g.com:2095/announce</td></tr>
<tr><td>File Size:</td>
<td><span style='color:#00f;'>461.78</span> MBs</td></tr>
<tr><td>Info Hash:</td>
<td>DDB3EA7B5DDABD0D6727255EBBFB5C90B2546ED1</td></tr></table>`;

test('feed items parse title, author, narrator, format, genres, language and a proxied cover', () => {
  const items = parseFeed(FEED);
  assert.equal(items.length, 2, 'non-post links are skipped');
  const [book, other] = items;
  assert.equal(book.id, 'enchanter-7-jack-bryce');
  assert.equal(book.title, 'Enchanter 7');
  assert.equal(book.author, 'Jack Bryce');
  assert.equal(book.narrator, 'Lewis Alexander, Rozelyn Rader');
  assert.equal(book.format, 'M4B');
  assert.equal(book.bitrate, '128 Kbps');
  assert.equal(book.language, 'English');
  assert.deepEqual(book.categories, ['Fantasy', 'LitRPG']);
  assert.equal(book.postedAt, '2026-10-18T23:53:25.000Z');
  assert.match(book.summary!, /^After a first year like mine/);
  assert.match(book.summary!, /– or so I thought/);
  assert.equal(book.coverUrl, `/api/requests/image?p=${encodeURIComponent('https://m.media-amazon.com/images/I/81iXTvLWaML._SL1500_.jpg')}&w=480`);
  assert.equal(other.coverUrl, undefined, 'covers from unknown hosts are not proxied');
});

test('search posts parse size, date, categories and language', () => {
  const [hit] = parseSearch(SEARCH);
  assert.equal(hit.id, 'dungeon-crawler-carl-season-3-matt-dinniman');
  assert.equal(hit.title, 'Dungeon Crawler Carl - Season 3 (Book 3)');
  assert.equal(hit.author, 'Matt Dinniman');
  assert.equal(hit.size, '1.48 GB');
  assert.equal(hit.format, 'M4B');
  assert.equal(hit.bitrate, 'Variable');
  assert.equal(hit.language, 'English');
  assert.deepEqual(hit.categories, ['Full Cast', 'LitRPG', 'Sci-Fi']);
  assert.equal(hit.postedAt?.slice(0, 10), '2026-10-13');
});

test('detail page yields the info hash, trackers and a magnet', () => {
  const d = parseDetail(DETAIL)!;
  assert.equal(d.infoHash, 'ddb3ea7b5ddabd0d6727255ebbfb5c90b2546ed1');
  assert.deepEqual(d.trackers, ['udp://tracker.torrent.eu.org:451/announce', 'http://tracker.bt4g.com:2095/announce']);
  assert.equal(d.size, '461.78 MB');
  const magnet = magnetFor(d, 'Enchanter 7');
  assert.match(magnet, /^magnet:\?xt=urn:btih:ddb3ea7b5ddabd0d6727255ebbfb5c90b2546ed1&dn=Enchanter%207&tr=udp%3A%2F%2Ftracker/);
  assert.equal(parseDetail('<html>no torrent</html>'), null);
});

test('slugs are strict and entities decode', () => {
  assert.equal(slugFromLink('https://audiobookbay.lu/abss/a-b-c/'), 'a-b-c');
  assert.equal(slugFromLink('https://audiobookbay.lu/abss/../etc/'), null);
  assert.equal(slugFromLink('https://audiobookbay.lu/member/x/'), null);
  assert.equal(decodeEntities('Tom &amp; Jerry &#8217;s &#x2014; &bogus;'), 'Tom & Jerry ’s — &bogus;');
});

test('index rows with a credit line in the author field yield the real author and narrator', async () => {
  const { indexAll } = await import('../src/services/audiobookbay.js');
  process.env.SEEKER_URL = 'http://seeker.test';
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify([
    { name: 'Blade Runner - Philip K. Dick', author: 'lagartojuancho99 Written by Philip K. Dick Read by Miguel Ortiz Format', info_hash: 'a'.repeat(40), genres: 'sci-fi' },
    { name: 'Plain - Jo Doe', author: 'Jo Doe', narrator: 'Al Reader', info_hash: 'b'.repeat(40), upload_date: '2025-11-26' },
  ]), { headers: { 'content-type': 'application/json' } })) as any;
  try {
    const rows = await indexAll();
    assert.deepEqual(rows.map(r => [r.author, r.narrator]), [['Philip K. Dick', 'Miguel Ortiz'], ['Jo Doe', 'Al Reader']]);
    assert.equal(rows[1].postedAt, '2025-11-26T00:00:00.000Z');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.SEEKER_URL;
  }
});
