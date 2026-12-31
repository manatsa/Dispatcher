// The exclusive Run handoff. An interactive agent session may open inside a job's own `work` checkout,
// but only when no one else is writing there. `takeOver` holds the job's owner lock for the session's
// whole life: the driver (which acquires the same lock before any step — orchestrate.drive returns
// `{owned}` and spawns nothing when it can't) therefore runs no worker in that checkout meanwhile, and
// main refuses revive/retry/resume/re-budget on the job until the session ends. The caller spawns the
// PTY in the returned `work` and MUST release the lock when it exits: the lock is a live app process's,
// so a leaked one freezes the job until the app quits.
//
// `acquire`/`release`/`load` are injected (the engine's orchestrate.acquire/release and run.load), so
// this stays testable against the real engine without a path to the packaged build.
import fs from 'node:fs';

export function takeOver(id, { acquire, release, load, exists = fs.existsSync }) {
  const run = load(id); // validates the id; throws on an unknown or malformed one
  const work = run.work;
  if (!work || !exists(work)) throw new Error('This job has no working copy to open yet.');
  let handle;
  try { handle = acquire(id); } catch { throw new Error('This job is working. Pause it first, then open a session.'); }
  // A plain `run` (CLI) job can have a live worker without owning the lock — never a second writer in work.
  if ((load(id).steps ?? []).some((s) => s.running)) { release(handle); throw new Error('A worker is still running in this job. Stop the job first.'); }
  return { work, handle };
}
