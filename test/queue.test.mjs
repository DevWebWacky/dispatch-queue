import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../queue.mjs';

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2027, 0, 5, 10);

function makeQueue(overrides = {}) {
  const published = [];
  const queue = createQueue({
    dailyLimit: 5,
    publish: async job => { published.push(job); },
    ...overrides,
  });
  return { queue, published };
}

test('same requestId in different workspaces creates separate jobs', () => {
  const { queue } = makeQueue();
  const a = queue.enqueue({ workspaceId: 'studio-a', requestId: 'r1', destination: 'chan-a', scheduledAt: T0 });
  const b = queue.enqueue({ workspaceId: 'studio-b', requestId: 'r1', destination: 'chan-b', scheduledAt: T0 });

  assert.notEqual(a.id, b.id);
  assert.equal(b.workspaceId, 'studio-b');
  assert.equal(b.destination, 'chan-b');
  assert.equal(queue.list().length, 2);
});

test('replay in same workspace returns the existing job unchanged', () => {
  const { queue } = makeQueue();
  const first = queue.enqueue({ workspaceId: 'studio-a', requestId: 'r1', destination: 'chan-a', scheduledAt: T0 });
  const replay = queue.enqueue({ workspaceId: 'studio-a', requestId: 'r1', destination: 'other', scheduledAt: T0 + HOUR });

  assert.equal(replay.id, first.id);
  assert.equal(replay.destination, 'chan-a');
  assert.equal(replay.scheduledAt, T0);
  assert.equal(queue.list().length, 1);
});