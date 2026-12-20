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

test('a job scheduled exactly at now is due', async () => {
  const { queue, published } = makeQueue();
  const job = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0);
  assert.deepEqual(published.map(j => j.id), [job.id]);
});

test('future jobs are not published', async () => {
  const { queue, published } = makeQueue();
  queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 + 1 });

  await queue.processDue(T0);
  assert.equal(published.length, 0);
  assert.equal(queue.list()[0].status, 'queued');
});

test('cancelled jobs never reach the publisher', async () => {
  const { queue, published } = makeQueue();
  const job = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });

  assert.equal(queue.cancel(job.id), true);
  await queue.processDue(T0 + HOUR);
  assert.equal(published.length, 0);
  assert.equal(queue.list()[0].status, 'cancelled');
});

test('jobs run by scheduled time, then enqueue order', async () => {
  const { queue, published } = makeQueue();
  const late = queue.enqueue({ workspaceId: 'w', requestId: 'late', destination: 'd', scheduledAt: T0 + HOUR });
  const earlyA = queue.enqueue({ workspaceId: 'w', requestId: 'a', destination: 'd', scheduledAt: T0 });
  const earlyB = queue.enqueue({ workspaceId: 'w', requestId: 'b', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0 + 2 * HOUR);
  assert.deepEqual(published.map(j => j.id), [earlyA.id, earlyB.id, late.id]);
});

const DAY = 24 * HOUR;

test('limit is per workspace, and a full workspace does not block others', async () => {
  const { queue, published } = makeQueue({ dailyLimit: 1 });
  const a1 = queue.enqueue({ workspaceId: 'a', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  const a2 = queue.enqueue({ workspaceId: 'a', requestId: 'r2', destination: 'd', scheduledAt: T0 + 1 });
  const b1 = queue.enqueue({ workspaceId: 'b', requestId: 'r1', destination: 'd', scheduledAt: T0 + 2 });

  await queue.processDue(T0 + HOUR);

  assert.deepEqual(published.map(j => j.id), [a1.id, b1.id]);
  assert.equal(queue.list().find(j => j.id === a2.id).status, 'queued');
});

test('a new UTC day opens new capacity', async () => {
  const { queue, published } = makeQueue({ dailyLimit: 1 });
  queue.enqueue({ workspaceId: 'a', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  const a2 = queue.enqueue({ workspaceId: 'a', requestId: 'r2', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0 + HOUR);
  await queue.processDue(T0 + 2 * HOUR); // same day, still full
  assert.equal(published.length, 1);

  await queue.processDue(T0 + DAY); // next UTC day
  assert.equal(published.length, 2);
  assert.equal(published[1].id, a2.id);
});

test('quota day follows the processing time at the UTC midnight boundary', async () => {
  const midnight = Date.UTC(2027, 0, 6);
  const { queue, published } = makeQueue({ dailyLimit: 1 });
  queue.enqueue({ workspaceId: 'a', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  queue.enqueue({ workspaceId: 'a', requestId: 'r2', destination: 'd', scheduledAt: T0 });
  const a3 = queue.enqueue({ workspaceId: 'a', requestId: 'r3', destination: 'd', scheduledAt: T0 });

  await queue.processDue(midnight - 1); // last millisecond of Jan 5
  await queue.processDue(midnight);     // first millisecond of Jan 6

  assert.equal(published.length, 2);
  assert.equal(queue.list().find(j => j.id === a3.id).status, 'queued');
});