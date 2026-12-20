# FINDINGS

All tests: `npm test` (Node's built-in runner, no dependencies added).
Each bug below was reproduced with a failing test first, then fixed.

## 1. Duplicate detection ignored the workspace

**Reproduce:** enqueue `{workspaceId: 'studio-a', requestId: 'r1'}` and then
`{workspaceId: 'studio-b', requestId: 'r1'}`.
**Expected:** two separate jobs. **Observed:** the second call returned
studio-a's job, so studio-b's message was silently dropped.
**Change:** `enqueue` now matches on `workspaceId` and `requestId` together.
**Test:** "same requestId in different workspaces creates separate jobs"
failed before the fix (same id returned) and passes after.
Replay tests (including after sent and after cancelled) are regression guards
and passed from the start.

## 2. Due boundary and cancelled jobs

**Reproduce:** (a) job scheduled exactly at `now`; (b) cancel a job, then call
`processDue`.
**Expected:** (a) published, because due means at or before `now`;
(b) never published. **Observed:** the filter used `scheduledAt < now`, and
`status !== sent && !== failed`, which let cancelled jobs through.
**Change:** filter is now `status === 'queued' && scheduledAt <= now`.
**Test:** "scheduled exactly at now is due" and "cancelled jobs never reach
the publisher". The future-job and ordering tests passed already and guard
against regressions.

## 3. Daily limit was global, never reset, and blocked everyone

**Reproduce:** limit 1, two workspaces, several jobs; then process on the next
UTC day.
**Expected:** limit applies per workspace per UTC day; a full workspace is
skipped while others continue; a new day opens capacity.
**Observed:** all sent jobs of all workspaces and days were counted together,
and `return` stopped the whole pass.
**Change:** count successful sends per workspace for the UTC day of the call's
`now` (`Math.floor(ms / 86400000)`), and `continue` past full workspaces.
**Test:** per-workspace test, next-day test, and a midnight-boundary test using
`midnight - 1` and `midnight`. All three failed before the fix.

## 4. Retry handling

**Reproduce:** a publisher that rejects for one job.
**Expected:** error recorded, job stays queued until the 3rd failed attempt,
then `failed`; one try per job per call; other jobs still run; success clears
`lastError`; failures use no quota.
**Observed:** the error was re-thrown and aborted the pass; the check was
`attempts > 3`, so it took four failures; `lastError` was never cleared.
**Change:** removed the re-throw, used `>=`, set `lastError = null` on success.
**Test:** five tests (rejection recorded, third-failure boundary with no
fourth attempt, once per call, error cleared with attempts counted, no quota
used). All failed before the fix.

## 5. Concurrency and the missing `sending` state

**Reproduce:** call `processDue` twice without awaiting, with a publisher held
open by a promise gate.
**Expected:** one publish per job, shared daily limit, `cancel` returns false
while sending, a job cancelled mid-pass is skipped.
**Observed:** the same job was published twice, the limit was exceeded, status
stayed `queued` during publishing, and mid-pass cancels were ignored.
**Change:** two mechanisms. (1) Jobs are set to `sending` before publishing,
and the loop re-checks `status === 'queued'` before each job. This stops the
same job being published twice and makes `cancel` return false mid-send.
(2) Calls are chained on a promise (`tail`) so they run one at a time, each
finishing its own full pass. This keeps the daily quota and the retry rule
correct across overlapping calls. A failed call cannot block later ones.
**Test:** four gate-based tests, all failed against the original code. A
further test checks that overlapping calls at the same time can retry a
failure after the first call finishes. Removing only the serialization line
makes the shared-limit and overlap-retry tests fail, which shows (2) is
needed on top of (1).

## 6. Other behaviour locked in with tests

`cancel` false cases (unknown, sent, failed, already cancelled), detached
snapshots from `list()` and `enqueue()`, enqueue ordering in `list()`, and a
publisher that throws synchronously. These passed from the start.

**Ordering tie-break:** the sort originally broke ties with `Number(id)`,
which depends on the ID format. The `jobs` array is already in enqueue
order and JavaScript's sort is stable, so I sort by `scheduledAt` only and
let array position break ties. The "scheduled time, then enqueue order"
test guards this.

## Tradeoffs and what is not covered

- **Design choice:** `processDue` no longer rejects on publisher errors.
  Failures are recorded on the job, so callers must read job status. I chose
  this because the requirements say failures are recorded and other jobs
  still run. An aggregate error at the end of the pass is an alternative.
- **Serialization:** running passes one at a time is simple and safe, but
  workspaces cannot publish in parallel, and one slow publish delays every
  later call. Per-job claiming with quota reservation would be faster but
  easier to get wrong.
- **Not covered:** publisher timeouts with unknown outcome (out of scope per
  the brief), input validation (inputs are well formed), and performance:
  lookups are linear scans, fine for this size.
- **Re-entrancy:** serialized passes mean a publisher that awaits
  `processDue` from inside itself would wait forever (confirmed with a
  quick script). The brief does not require this, so I left it.

## Tools used

I used Claude as a pair-coder. After I found the bugs, it explained each bug and gave a proposed code
and tests, and I reviewed them manually before usage. I checked its output by running the
tests before each fix (to see them fail for the expected reason) and after
(to see them pass), and by reading each change against the requirements.
I also temporarily removed the serialisation line to confirm the tests catch
it, the shared-daily-limit test and the overlap-retry test failed without it,
then passed again after I restored it. The "published only once" test still
passed in that experiment, because the `sending` status alone already stops a
second call from picking up the same job. Serialization is what keeps the
shared quota and the retry rule correct. VScode was used as the IDE

## If I had more time

Add a test with several workspaces under concurrency, and consider per-job
claiming so workspaces can publish in parallel.