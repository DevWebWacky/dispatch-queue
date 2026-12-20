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

function flakyPublisher(failIds) {
  const calls = [];
  const publish = async job => {
    calls.push(job.id);
    if (failIds.has(job.id)) throw new Error('vendor said no');
  };
  return { publish, calls };
}

test('a rejection is recorded, job stays queued, and other jobs still run', async () => {
  const failIds = new Set(['1']);
  const { publish, calls } = flakyPublisher(failIds);
  const { queue } = makeQueue({ publish });
  const bad = queue.enqueue({ workspaceId: 'w', requestId: 'bad', destination: 'd', scheduledAt: T0 });
  const good = queue.enqueue({ workspaceId: 'w', requestId: 'good', destination: 'd', scheduledAt: T0 + 1 });

  await queue.processDue(T0 + HOUR);

  const rows = queue.list();
  const badRow = rows.find(j => j.id === bad.id);
  const goodRow = rows.find(j => j.id === good.id);
  assert.equal(badRow.status, 'queued');
  assert.equal(badRow.attempts, 1);
  assert.equal(badRow.lastError, 'vendor said no');
  assert.equal(goodRow.status, 'sent');
  assert.deepEqual(calls, [bad.id, good.id]);
});

test('a job becomes failed on its third failed attempt and is never retried again', async () => {
  const { publish, calls } = flakyPublisher(new Set(['1']));
  const { queue } = makeQueue({ publish });
  queue.enqueue({ workspaceId: 'w', requestId: 'bad', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0 + 1 * HOUR);
  await queue.processDue(T0 + 2 * HOUR);
  assert.equal(queue.list()[0].status, 'queued'); // only 2 failures so far

  await queue.processDue(T0 + 3 * HOUR);
  assert.equal(queue.list()[0].status, 'failed');
  assert.equal(queue.list()[0].attempts, 3);

  await queue.processDue(T0 + 4 * HOUR);
  assert.equal(calls.length, 3); // no 4th attempt
});

test('a job is tried at most once per processDue call', async () => {
  const { publish, calls } = flakyPublisher(new Set(['1']));
  const { queue } = makeQueue({ publish });
  queue.enqueue({ workspaceId: 'w', requestId: 'bad', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0 + HOUR);
  assert.equal(calls.length, 1);
  assert.equal(queue.list()[0].attempts, 1);
});

test('a later success clears the old error and counts every attempt', async () => {
  const failIds = new Set(['1']);
  const { publish } = flakyPublisher(failIds);
  const { queue } = makeQueue({ publish });
  queue.enqueue({ workspaceId: 'w', requestId: 'r', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0 + HOUR);
  assert.equal(queue.list()[0].lastError, 'vendor said no');

  failIds.delete('1');
  await queue.processDue(T0 + 2 * HOUR);

  const row = queue.list()[0];
  assert.equal(row.status, 'sent');
  assert.equal(row.attempts, 2);
  assert.equal(row.lastError, null);
});

test('failed attempts consume no daily quota', async () => {
  const { publish } = flakyPublisher(new Set(['1']));
  const { queue } = makeQueue({ dailyLimit: 1, publish });
  queue.enqueue({ workspaceId: 'w', requestId: 'bad', destination: 'd', scheduledAt: T0 });
  const good = queue.enqueue({ workspaceId: 'w', requestId: 'good', destination: 'd', scheduledAt: T0 + 1 });

  await queue.processDue(T0 + HOUR);
  assert.equal(queue.list().find(j => j.id === good.id).status, 'sent');
});

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

test('overlapping processDue calls publish a job only once', async () => {
  const gate = deferred();
  const calls = [];
  const { queue } = makeQueue({
    publish: async job => { calls.push(job.id); await gate.promise; },
  });
  queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });

  const p1 = queue.processDue(T0 + HOUR);
  const p2 = queue.processDue(T0 + HOUR);
  gate.resolve();
  await Promise.all([p1, p2]);

  assert.deepEqual(calls, ['1']);
  assert.equal(queue.list()[0].attempts, 1);
});

test('overlapping calls respect the same daily limit', async () => {
  const gate = deferred();
  const calls = [];
  const { queue } = makeQueue({
    dailyLimit: 1,
    publish: async job => { calls.push(job.id); await gate.promise; },
  });
  queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  queue.enqueue({ workspaceId: 'w', requestId: 'r2', destination: 'd', scheduledAt: T0 });

  const p1 = queue.processDue(T0 + HOUR);
  const p2 = queue.processDue(T0 + HOUR);
  gate.resolve();
  await Promise.all([p1, p2]);

  assert.equal(calls.length, 1);
});

test('cancel returns false once a job is being sent', async () => {
  const gate = deferred();
  const started = deferred();
  const { queue } = makeQueue({
    publish: async () => { started.resolve(); await gate.promise; },
  });
  const job = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });

  const p = queue.processDue(T0 + HOUR);
  await started.promise;

  assert.equal(queue.list()[0].status, 'sending');
  assert.equal(queue.cancel(job.id), false);

  gate.resolve();
  await p;
  assert.equal(queue.list()[0].status, 'sent');
});

test('a job cancelled mid-pass is not published', async () => {
  const gate = deferred();
  const started = deferred();
  const calls = [];
  const { queue } = makeQueue({
    publish: async job => {
      calls.push(job.id);
      if (job.id === '1') { started.resolve(); await gate.promise; }
    },
  });
  queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  const second = queue.enqueue({ workspaceId: 'w', requestId: 'r2', destination: 'd', scheduledAt: T0 + 1 });

  const p = queue.processDue(T0 + HOUR);
  await started.promise;
  assert.equal(queue.cancel(second.id), true);

  gate.resolve();
  await p;
  assert.deepEqual(calls, ['1']);
  assert.equal(queue.list()[1].status, 'cancelled');
});

test('replay after the job was sent returns the existing row', async () => {
  const { queue } = makeQueue();
  const first = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  await queue.processDue(T0 + HOUR);

  const replay = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'other', scheduledAt: T0 + DAY });
  assert.equal(replay.id, first.id);
  assert.equal(replay.status, 'sent');
  assert.equal(replay.destination, 'd');
  assert.equal(replay.scheduledAt, T0);
  assert.equal(queue.list().length, 1);
});

test('replay after cancellation returns the cancelled row', () => {
  const { queue } = makeQueue();
  const first = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  queue.cancel(first.id);

  const replay = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'other', scheduledAt: T0 + DAY });
  assert.equal(replay.id, first.id);
  assert.equal(replay.status, 'cancelled');
  assert.equal(queue.list().length, 1);
});

test('list and enqueue return detached snapshots, in enqueue order', () => {
  const { queue } = makeQueue();
  const returned = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 + HOUR });
  queue.enqueue({ workspaceId: 'w', requestId: 'r2', destination: 'd', scheduledAt: T0 });

  returned.status = 'sent';
  const snapshot = queue.list();
  snapshot[0].status = 'failed';
  snapshot[0].destination = 'hacked';

  const fresh = queue.list();
  assert.equal(fresh[0].status, 'queued');
  assert.equal(fresh[0].destination, 'd');
  assert.deepEqual(fresh.map(j => j.requestId), ['r1', 'r2']); // enqueue order, not time order
});

test('cancel returns false for unknown, sent, failed and already-cancelled jobs', async () => {
  const { publish } = flakyPublisher(new Set(['2']));
  const { queue } = makeQueue({ publish });
  const sent = queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });
  const bad = queue.enqueue({ workspaceId: 'w', requestId: 'r2', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0 + 1 * HOUR);
  await queue.processDue(T0 + 2 * HOUR);
  await queue.processDue(T0 + 3 * HOUR);

  assert.equal(queue.cancel(sent.id), false); // sent
  assert.equal(queue.cancel(bad.id), false);  // failed
  assert.equal(queue.cancel('999'), false);   // unknown

  const fresh = queue.enqueue({ workspaceId: 'w', requestId: 'r3', destination: 'd', scheduledAt: T0 });
  assert.equal(queue.cancel(fresh.id), true);
  assert.equal(queue.cancel(fresh.id), false); // already cancelled
});

test('a publisher that throws synchronously is handled like a rejection', async () => {
  const { queue } = makeQueue({ publish: () => { throw new Error('sync boom'); } });
  queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });

  await queue.processDue(T0 + HOUR);
  const row = queue.list()[0];
  assert.equal(row.status, 'queued');
  assert.equal(row.lastError, 'sync boom');
});

test('a failure in one call does not jam later overlapping calls', async () => {
  const gate = deferred();
  let calls = 0;
  const { queue } = makeQueue({
    publish: async () => { calls += 1; await gate.promise; throw new Error('fail'); },
  });
  queue.enqueue({ workspaceId: 'w', requestId: 'r1', destination: 'd', scheduledAt: T0 });

  const p1 = queue.processDue(T0 + HOUR);
  const p2 = queue.processDue(T0 + HOUR); // same logical time, may retry after p1 finishes
  gate.resolve();
  await Promise.all([p1, p2]);

  assert.equal(calls, 2);
  assert.equal(queue.list()[0].attempts, 2);
});