import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeAllStreams,
  closeStreams,
  connectionCount,
  emit,
  streamCapReached,
  subscribe,
} from '../src/services/events.js';

test('live notification streams are ended and released during shutdown', () => {
  let ended = 0;
  const response = {
    writableEnded: false,
    end() { this.writableEnded = true; ended += 1; },
  } as any;

  const unsubscribe = subscribe(7, response);
  assert.equal(connectionCount(), 1);
  assert.equal(closeAllStreams(), 1);
  assert.equal(ended, 1);
  assert.equal(connectionCount(), 0);

  // Cleanup callbacks can still arrive after the registry was drained.
  unsubscribe();
  assert.equal(closeAllStreams(), 0);
});

test('the newest stream is refused at the per-user cap instead of evicting the oldest', () => {
  const responses = Array.from({ length: 5 }, () => ({
    writableEnded: false,
    end() { this.writableEnded = true; },
  }) as any);
  assert.equal(streamCapReached(9), false);
  const unsubscribers = responses.map(response => subscribe(9, response));
  assert.equal(streamCapReached(9), true);
  assert.equal(streamCapReached(10), false);
  assert.equal(responses.some(response => response.writableEnded), false);

  unsubscribers[0]();
  assert.equal(streamCapReached(9), false);
  for (const unsubscribe of unsubscribers) unsubscribe();
  assert.equal(connectionCount(), 0);
});

test('revoking sessions ends their live streams but keeps the caller\'s own', () => {
  closeAllStreams();
  const stream = () => ({ writableEnded: false, end() { this.writableEnded = true; } }) as any;
  const mine = stream(), other = stream(), legacy = stream(), someoneElse = stream();
  subscribe(7, mine, 'session-mine');
  subscribe(7, other, 'session-other');
  subscribe(7, legacy);
  subscribe(8, someoneElse, 'session-other');

  // Logout / single-session revoke: only that session's stream.
  assert.equal(closeStreams(7, undefined, 'session-other'), 1);
  assert.deepEqual([mine, other, legacy, someoneElse].map(item => item.writableEnded), [false, true, false, false]);

  // Password change / "sign out others": everything except the caller's session.
  assert.equal(closeStreams(7, 'session-mine'), 1);
  assert.deepEqual([mine.writableEnded, legacy.writableEnded], [false, true]);

  // Deactivation / admin reset: everything for that user.
  assert.equal(closeStreams(7), 1);
  assert.equal(mine.writableEnded, true);
  assert.equal(someoneElse.writableEnded, false);
  assert.equal(closeAllStreams(), 1);
});

test('combined streams get named notification frames; legacy streams keep plain data frames', () => {
  closeAllStreams();
  const stream = () => ({ writes: [] as string[], writableEnded: false, write(chunk: string) { this.writes.push(chunk); }, end() { this.writableEnded = true; } }) as any;
  const legacy = stream(), combined = stream(), someoneElse = stream();
  subscribe(7, legacy, 'session-a');
  subscribe(7, combined, 'session-b', true);
  subscribe(8, someoneElse, 'session-c', true);

  emit(7, { type: 'notification', title: 'Done' });
  const data = `data: ${JSON.stringify({ type: 'notification', title: 'Done' })}\n\n`;
  assert.deepEqual(legacy.writes, [data]);
  assert.deepEqual(combined.writes, [`event: notification\n${data}`]);
  assert.deepEqual(someoneElse.writes, []);

  // A combined stream counts toward the same per-user cap and is ended by the same session revocation.
  const extra = Array.from({ length: 3 }, () => stream());
  for (const response of extra) subscribe(7, response, undefined, true);
  assert.equal(streamCapReached(7), true);
  assert.equal(closeStreams(7, undefined, 'session-b'), 1);
  assert.equal(combined.writableEnded, true);
  assert.equal(legacy.writableEnded, false);
  assert.equal(streamCapReached(7), false);
  assert.equal(closeAllStreams(), 5);
});
