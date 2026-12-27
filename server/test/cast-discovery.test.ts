import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCastTxt } from '../src/services/cast.js';

/** A DNS answer as a Cast device sends it: a question, then TXT records with a shortened name. */
function answer(...records: string[][]): Buffer {
  const name = Buffer.from('\x0b_googlecast\x04_tcp\x05local\x00', 'latin1');
  const header = Buffer.from([0, 0, 0x84, 0, 0, 1, 0, records.length, 0, 0, 0, 0]);
  return Buffer.concat([header, name, Buffer.from([0, 12, 0, 1]), ...records.map(entries => {
    const data = Buffer.concat(entries.map(e => Buffer.concat([Buffer.from([Buffer.byteLength(e)]), Buffer.from(e)])));
    const size = Buffer.alloc(2); size.writeUInt16BE(data.length);
    return Buffer.concat([Buffer.from([0xc0, 12, 0, 16, 0x80, 1, 0, 0, 0, 120]), size, data]);
  })]);
}
test('a Google Home has no screen, a Chromecast does', () => {
  assert.deepEqual(parseCastTxt(answer(['id=abc', 'md=Google Home Mini', 'ca=199172', 'fn=Kitchen'])), { name: 'Kitchen', screen: false });
  assert.deepEqual(parseCastTxt(answer(['md=Chromecast', 'fn=Zolder é = 2', 'ca=201221'])), { name: 'Zolder é = 2', screen: true });
});
test('the group a device leads is not the device itself', () => {
  const group = ['id=x', 'md=Google Cast Group', 'ca=199204', 'fn=Whole house'], tv = ['md=Chromecast', 'ca=201221', 'fn=Living room'];
  assert.deepEqual(parseCastTxt(answer(group, tv)), { name: 'Living room', screen: true });
  assert.deepEqual(parseCastTxt(answer(tv, group)), { name: 'Living room', screen: true });
  assert.deepEqual(parseCastTxt(answer(group)), { name: null, screen: null });
});
test('an answer that is cut off or something else says nothing, and does not fail', () => {
  const whole = answer(['md=Chromecast', 'fn=Living room', 'ca=201221']);
  for (let length = 0; length < whole.length; length++) assert.doesNotThrow(() => parseCastTxt(whole.subarray(0, length)));
  assert.deepEqual(parseCastTxt(Buffer.from('nothing here')), { name: null, screen: null });
  assert.deepEqual(parseCastTxt(answer(['md=Chromecast'])), { name: null, screen: null });
});
