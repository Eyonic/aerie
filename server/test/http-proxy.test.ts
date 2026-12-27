import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { parseRawResponse, proxiedText } from '../src/services/http-proxy.js';

test('raw tunnel responses parse, including chunked bodies', async () => {
  const plain = parseRawResponse(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\n\r\n<rss/>'));
  assert.deepEqual([plain.status, plain.headers['content-type'], plain.body.toString()], [200, 'text/xml', '<rss/>']);
  const chunked = parseRawResponse(Buffer.from('HTTP/1.1 429 Too Many\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n<rss\r\n3\r\n/>x\r\n0\r\n\r\n'));
  assert.deepEqual([chunked.status, chunked.body.toString()], [429, '<rss/>x']);
  assert.throws(() => parseRawResponse(Buffer.from('garbage')));
});

test('a proxy that never answers is given up on, and its connection is closed', async t => {
  let closed!: () => void;
  const released = new Promise<void>(resolve => { closed = resolve; });
  const proxy = net.createServer(socket => {
    socket.on('data', () => {}); socket.on('error', () => {}); socket.on('close', () => closed());
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const { port } = proxy.address() as net.AddressInfo;
  await assert.rejects(proxiedText('https://example.test/', `http://127.0.0.1:${port}`, { timeoutMs: 100 }), /timeout/);
  const timer = setTimeout(() => {}, 2_000);
  assert.equal(await Promise.race([released.then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('leaked'), 1_000))]), 'closed');
  clearTimeout(timer);
});
