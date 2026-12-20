const MAX_ATTEMPTS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const utcDay = ms => Math.floor(ms / DAY_MS);

export function createQueue({ dailyLimit, publish }) {
  const jobs = [];
  let nextId = 1;

  function enqueue({ workspaceId, requestId, destination, scheduledAt }) {
    const existing = jobs.find(
      job => job.workspaceId === workspaceId && job.requestId === requestId
);
    if (existing) return { ...existing };

    const job = {
      id: String(nextId++),
      workspaceId,
      requestId,
      destination,
      scheduledAt,
      status: 'queued',
      attempts: 0,
      sentAt: null,
      lastError: null,
    };
    jobs.push(job);
    return { ...job };
  }

  function cancel(id) {
    const job = jobs.find(row => row.id === id);
    if (job?.status !== 'queued') return false;
    job.status = 'cancelled';
    return true;
  }

  function list() {
    return jobs.map(job => ({ ...job }));
  }

      let tail = Promise.resolve();

  function processDue(now) {
    const run = tail.then(() => runPass(now));
    tail = run.catch(() => {});
    return run;
  }

  async function runPass(now) {
    const due = jobs
      .filter(job => job.status === 'queued' && job.scheduledAt <= now)
      .sort((a, b) => a.scheduledAt - b.scheduledAt || Number(a.id) - Number(b.id));

    const today = utcDay(now);
    const sentToday = new Map();
    for (const job of jobs) {
      if (job.status === 'sent' && utcDay(job.sentAt) === today) {
        sentToday.set(job.workspaceId, (sentToday.get(job.workspaceId) ?? 0) + 1);
      }
    }

    for (const job of due) {
      if (job.status !== 'queued') continue;
      if ((sentToday.get(job.workspaceId) ?? 0) >= dailyLimit) continue;

      job.status = 'sending';
      job.attempts += 1;
      try {
        await publish({ ...job });
        job.status = 'sent';
        job.sentAt = now;
        job.lastError = null;
        sentToday.set(job.workspaceId, (sentToday.get(job.workspaceId) ?? 0) + 1);
      } catch (error) {
        job.lastError = error instanceof Error ? error.message : String(error);
        job.status = job.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued';
      }
    }
  }
  return { enqueue, cancel, list, processDue };
}
