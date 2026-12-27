import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cuesForSegment, decodeSubtitle, jobFailureText, parseSubs, readTranslation, tidyCues, toVtt, voicedRange,
} from '../src/services/subtitles.js';

test('times are rounded to a valid VTT time, also just below a whole second', () => {
  const vtt = toVtt([{ start: 5.9996, end: 59.99999, text: 'Hello' }, { start: 3599.9999, end: 3601.5, text: 'Bye' }]);
  assert.match(vtt, /00:00:06\.000 --> 00:01:00\.000/);
  assert.match(vtt, /01:00:00\.000 --> 01:00:01\.500/);
});

test('an empty line or an arrow in the text cannot break the file', () => {
  const cues = parseSubs(toVtt([{ start: 1, end: 2, text: 'One\n\nTwo --> three' }, { start: 3, end: 4, text: 'Next' }]));
  assert.deepEqual(cues.map(cue => cue.text), ['One\nTwo \u2192 three', 'Next']);
});

test('blank lines with spaces separate subtitles too', () => {
  const cues = parseSubs('1\r\n00:00:01,000 --> 00:00:02,000\r\nOne\r\n \r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nTwo\r\n');
  assert.deepEqual(cues.map(cue => [cue.start, cue.text]), [[1, 'One'], [3, 'Two']]);
});

test('text that was encoded twice is repaired, and good characters next to it stay', () => {
  const twice = new TextDecoder('windows-1252').decode(Buffer.from('It\u2019s a caf\u00e9 \u2013 \u201cr\u00e9al\u201c'));
  assert.equal(decodeSubtitle(Buffer.from(`${twice} \u20ac5 \u2019t`)), 'It\u2019s a caf\u00e9 \u2013 \u201cr\u00e9al\u201c \u20ac5 \u2019t');
  assert.equal(decodeSubtitle(Buffer.from('N\u00c3O, ch\u00e2teau \u20ac5')), 'N\u00c3O, ch\u00e2teau \u20ac5');
  assert.equal(decodeSubtitle(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x92, 0x74])), 'caf\u00e9 \u2019t');
});

test('clean up keeps repeated answers and people who speak at the same time', () => {
  const cues = tidyCues([
    { start: 10, end: 11, text: 'Yes.' },
    { start: 50, end: 51, text: 'Yes.' },
    { start: 60, end: 62, text: '- Go!' },
    { start: 60, end: 61, text: '- No!' },
    { start: 60, end: 62, text: '- Go!' },
    { start: 55, end: 56, text: '{\\an8}<i>Q&amp;A &#99999999;</i>' },
    { start: 56.1, end: 57, text: 'Q&A' },
  ]);
  assert.deepEqual(cues, [
    { start: 10, end: 11, text: 'Yes.' },
    { start: 50, end: 51, text: 'Yes.' },
    { start: 55, end: 57, text: 'Q&A' },
    { start: 60, end: 62, text: '- Go!\n- No!' },
  ]);
});

test('spoken lines appear with the voice and do not stay on screen through silence', () => {
  const levels = [...Array(400).fill(0.001), ...Array(100).fill(0.1), ...Array(500).fill(0.001)];
  assert.deepEqual(voicedRange(levels), { from: 390, to: 525 });
  assert.deepEqual(voicedRange(Array(300).fill(0.001)), { from: 0, to: 300 });
  const [only] = cuesForSegment(0, 20, 'Yes.');
  assert.ok(only.end - only.start <= 7);
  const slow = cuesForSegment(0, 22, 'This is the first one. This is the second one.');
  assert.ok(slow[0].end === 7 && slow[1].start > 10, 'the second line waits until it is spoken');
});

test('no sentence is lost in fast speech, and numbers and Japanese are split where a sentence ends', () => {
  const fast = cuesForSegment(0, 6, Array.from({ length: 10 }, (_, index) => `No ${index}.`).join(' '));
  assert.equal(fast.length, 10);
  assert.ok(fast.every(cue => cue.end - cue.start > 0.5));
  assert.deepEqual(cuesForSegment(0, 8, 'It costs 3.5 euro. Really?').map(cue => cue.text), ['It costs 3.5 euro.', 'Really?']);
  assert.deepEqual(cuesForSegment(0, 8, '\u306f\u3044\u3002\u884c\u3053\u3046\uff01').map(cue => cue.text), ['\u306f\u3044\u3002', '\u884c\u3053\u3046\uff01']);
});

test('a translation is only used when every line has its own answer', () => {
  const batch = [{ i: 0, text: 'Hi' }, { i: 1, text: '\u266a' }];
  assert.deepEqual(readTranslation('```json\n[{"i":1,"text":""},{"i":0,"text":"Hoi\\\\njij"}]\n```', batch), ['Hoi\njij', '\u266a']);
  assert.equal(readTranslation('[{"i":0,"text":"Hoi"}]', batch), null);
  assert.equal(readTranslation('[{"i":0,"text":"Hoi"},{"i":0,"text":"x"}]', batch), null);
  assert.equal(readTranslation('[{"i":0,"text":""},{"i":1,"text":"x"}]', batch), null);
  assert.equal(readTranslation('Sorry, I cannot do that.', batch), null);
});

test('failure codes become sentences', () => {
  assert.match(jobFailureText(new Error('subtitle_translation_failed')), /already translated are kept/);
  assert.equal(jobFailureText(new Error('No speech was found in this video.')), 'No speech was found in this video.');
});
