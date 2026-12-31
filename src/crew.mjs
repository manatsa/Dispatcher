// A fan-out leader. run.mjs starts ONE of these, detached, as a workflow step whose `By:` names two
// or more reading roles, and hands it a spec on stdin. The leader starts each reviewer in its OWN
// process group (this leader's group, since run.mjs started the leader detached), so the leader's pid
// is the step's single `<n>.pid` and the existing group-kill (`-pid`) reaches every reviewer. It makes
// no file in a project, opens no socket, and runs only the programs the spec names.
//
// It ignores the stop signals and exits only once every reviewer has exited, so it outlives them and
// records each one's exit. If a reviewer traps SIGTERM, run.mjs's finish() SIGKILLs the whole group.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { /* outlive the reviewers */ });

const spec = (() => { try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; } })();
const reviewers = Array.isArray(spec.reviewers) ? spec.reviewers : [];
if (!reviewers.length) process.exit(0); // an empty or partial spec starts nothing

const done = (rec) => { try { fs.writeSync(spec.doneFd, `${JSON.stringify(rec)}\n`); } catch { /* the kill matters more than the record */ } };
let left = reviewers.length;
const over = () => { if (--left <= 0) process.exit(0); };
// A reviewer past its time ends the WHOLE crew: a step is joined, so one slow reviewer already fails it.
// Kill this leader's own process group, not just the child — the child may have spawned a shell and tools
// that a plain child.kill() would leave running (and orphan once the leader exits). The leader ignores
// SIGTERM (above), so it outlives the reviewers long enough to record the timeout, then the group SIGKILL
// takes it down with the rest.
let killing = false;
const killAll = () => { if (killing) return; killing = true; try { process.kill(-process.pid, 'SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { process.kill(-process.pid, 'SIGKILL'); } catch { /* gone */ } }, 2000); };
for (const [k, r] of reviewers.entries()) {
  let child;
  let settled = false;
  const settle = (rec) => { if (settled) return; settled = true; done(rec); over(); }; // one done line per reviewer: a timeout record is not overwritten by the kill's exit
  try { child = spawn(r.file, r.args, { cwd: r.cwd, env: r.env, stdio: ['ignore', r.outFd, r.logFd] }); } // not detached: the reviewer joins this leader's group
  catch (e) { settle({ k, code: null, signal: null, error: String(e?.message ?? e) }); continue; }
  const cap = r.minutes > 0 ? setTimeout(() => { settle({ k, code: null, signal: null, timeout: true, error: `ran past its ${r.minutes} minutes` }); killAll(); }, r.minutes * 60000) : null;
  child.on('error', (e) => { if (cap) clearTimeout(cap); settle({ k, code: null, signal: null, error: String(e?.message ?? e) }); });
  child.on('exit', (code, signal) => { if (cap) clearTimeout(cap); settle({ k, code, signal }); });
}
