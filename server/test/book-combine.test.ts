import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { activeCombines, BOOK_DOWNLOAD_MAX_BYTES, bookDownloadSize, bookTooBigToDownload, combineArgs, combinedSizeEstimate, combineMode, concatList, streamCombinedBook } from '../src/services/book-combine.js';

const part = (codec: string, channels: number, durationSec = 3600, size = 30_000_000) => ({ codec, channels, durationSec, size });

test('MP3 parts with one channel layout are joined without re-encoding', () => {
  assert.deepEqual(combineMode([part('mp3', 2), part('mp3', 2)]), { mode: 'copy' });
  assert.equal(combinedSizeEstimate([part('mp3', 2), part('mp3', 2)]), 60_000_000);
});

test('other mixes are re-encoded to constant-bitrate MP3', () => {
  assert.deepEqual(combineMode([part('aac', 2), part('aac', 2)]), { mode: 'encode', channels: 2, bitrateKbps: 96 });
  assert.deepEqual(combineMode([part('aac', 1)]), { mode: 'encode', channels: 1, bitrateKbps: 64 });
  assert.deepEqual(combineMode([part('mp3', 1), part('mp3', 2)]), { mode: 'encode', channels: 2, bitrateKbps: 96 });
  assert.deepEqual(combineMode([part('mp3', 2), part('aac', 2)]), { mode: 'encode', channels: 2, bitrateKbps: 96 });
  assert.equal(combinedSizeEstimate([part('aac', 2, 3600), part('aac', 2, 3600)]), 7200 * 96 * 125);
});

test('ffmpeg reads its inputs from stdin and writes one MP3 to stdout', () => {
  const copy = combineArgs({ mode: 'copy' }, { title: 'Book\nOne', author: 'A. Writer' });
  assert.deepEqual(copy.slice(copy.indexOf('-i'), copy.indexOf('-i') + 2), ['-i', 'pipe:0']);
  assert.ok(copy.join(' ').includes('-c:a copy'));
  assert.ok(copy.includes('title=Book One'));
  assert.ok(copy.includes('artist=A. Writer'));
  assert.deepEqual(copy.slice(-3), ['-f', 'mp3', 'pipe:1']);
  assert.ok(!copy.some(arg => arg.includes('http://')), 'no upstream URL on the command line');
  const encode = combineArgs({ mode: 'encode', channels: 1, bitrateKbps: 64 }, { title: 'T', author: '' });
  assert.ok(encode.join(' ').includes('-c:a libmp3lame -b:a 64k -ac 1'));
  assert.ok(!encode.some(arg => arg.startsWith('artist=')));
});

test('the concat list refuses values that could inject directives', () => {
  assert.equal(concatList(['http://abs:80/a?token=x', 'http://abs:80/b?token=x']),
    'ffconcat version 1.0\nfile http://abs:80/a?token=x\nfile http://abs:80/b?token=x\n');
  assert.throws(() => concatList(['http://abs/a\nfile /etc/passwd']), /combine_source_invalid/);
  assert.throws(() => concatList(['/etc/passwd']), /combine_source_invalid/);
  assert.throws(() => concatList(["http://abs/a' x"]), /combine_source_invalid/);
});

function fakeResponse() {
  const res: any = new EventEmitter();
  res.headers = {} as Record<string, string>; res.body = [] as Buffer[]; res.headersSent = false; res.destroyed = false;
  res.statusCode = 0;
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.setHeader = (name: string, value: string) => { res.headers[name.toLowerCase()] = value; };
  res.json = (value: unknown) => { res.headersSent = true; res.jsonBody = value; res.ended = true; };
  res.write = (chunk: Buffer) => { res.headersSent = true; res.body.push(chunk); return true; };
  res.end = () => { res.ended = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function fakeChild() {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; child.emit('close', null); };
  child.input = '';
  child.stdin.on('data', (chunk: Buffer) => { child.input += String(chunk); });
  return child;
}

const input = { urls: ['http://abs/a?token=k', 'http://abs/b?token=k'], mode: { mode: 'copy' } as const, title: 'T', author: 'A' };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a combined book streams as one audio/mpeg body', async () => {
  const child = fakeChild(); const res = fakeResponse(); let hooked = 0;
  const done = streamCombinedBook({} as any, res, { ...input, beforeBody: () => { hooked++; } }, (() => child) as any);
  assert.equal(activeCombines(), 1);
  await tick();
  assert.match(child.input, /^ffconcat version 1\.0\nfile http:\/\/abs\/a\?token=k\nfile http:\/\/abs\/b/);
  child.stdout.write(Buffer.from('ID3')); child.stdout.write(Buffer.from('more'));
  await tick();
  child.emit('close', 0);
  await done;
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'audio/mpeg');
  assert.equal(hooked, 1);
  assert.equal(Buffer.concat(res.body).toString(), 'ID3more');
  assert.equal(res.ended, true);
  assert.equal(activeCombines(), 0);
});

test('a failure before any audio is a JSON error, and mid-stream cuts the connection', async () => {
  let child = fakeChild(); let res = fakeResponse();
  let done = streamCombinedBook({} as any, res, input, (() => child) as any);
  child.emit('close', 1);
  await done;
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.jsonBody, { error: 'combine_failed' });

  child = fakeChild(); res = fakeResponse();
  done = streamCombinedBook({} as any, res, input, (() => child) as any);
  child.stdout.write(Buffer.from('partial'));
  await tick();
  child.emit('close', 1);
  await done;
  assert.equal(res.destroyed, true);
  assert.notEqual(res.ended, true);
  assert.equal(activeCombines(), 0);
});

test('a closed connection stops ffmpeg, and a third simultaneous book is asked to wait', async () => {
  const first = fakeChild(); const second = fakeChild();
  const resA = fakeResponse(); const resB = fakeResponse(); const resC = fakeResponse();
  const a = streamCombinedBook({} as any, resA, input, (() => first) as any);
  const b = streamCombinedBook({} as any, resB, input, (() => second) as any);
  await streamCombinedBook({} as any, resC, input, (() => { throw new Error('must not spawn'); }) as any);
  assert.equal(resC.statusCode, 429);
  assert.deepEqual(resC.jsonBody, { error: 'download_busy' });
  resA.emit('close');
  await a;
  assert.equal(first.killed, true);
  second.emit('close', 0);
  await b;
  assert.equal(activeCombines(), 0);
});

test('really big books are not offered as a download', () => {
  const GB = 1024 ** 3;
  // One file: its real size counts.
  assert.equal(bookDownloadSize([part('aac', 2, 3600, 1.2 * GB)]), 1.2 * GB);
  assert.equal(bookTooBigToDownload([part('aac', 2, 3600, 1.2 * GB)]), false);
  assert.equal(bookTooBigToDownload([part('aac', 2, 3600, BOOK_DOWNLOAD_MAX_BYTES)]), false);
  assert.equal(bookTooBigToDownload([part('aac', 2, 3600, BOOK_DOWNLOAD_MAX_BYTES + 1)]), true);
  // MP3 parts joined as they are: the sum of the parts.
  assert.equal(bookTooBigToDownload([part('mp3', 2, 3600, 1.9 * GB), part('mp3', 2, 3600, 1.9 * GB)]), false);
  assert.equal(bookTooBigToDownload([part('mp3', 2, 3600, 2.1 * GB), part('mp3', 2, 3600, 2.1 * GB)]), true);
  // Re-encoded: the size the MP3 will have, not the size on disk (391 h at 96 kbit/s is ~16 GB).
  const series = Array.from({ length: 17 }, () => part('aac', 2, 23 * 3600, 0.2 * GB));
  assert.equal(bookTooBigToDownload(series), true);
  assert.equal(bookTooBigToDownload([part('aac', 2, 20 * 3600), part('aac', 2, 20 * 3600)]), false);
  assert.equal(bookTooBigToDownload([]), false);
});
