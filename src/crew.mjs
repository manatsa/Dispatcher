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
for (const [k, r] of reviewers.entries()) {
  let child;
  try { child = spawn(r.file, r.args, { cwd: r.cwd, env: r.env, stdio: ['ignore', r.outFd, r.logFd] }); } // not detached: the reviewer joins this leader's group
  catch (e) { done({ k, code: null, signal: null, error: String(e?.message ?? e) }); over(); continue; }
  // Each reviewer keeps its own time cap: run.mjs's finish() caps the whole leader, but a quick reviewer
  // paired with a slow one must not inherit the slow one's budget.
  const cap = r.minutes > 0 ? setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 2000); }, r.minutes * 60000) : null;
  child.on('error', (e) => { if (cap) clearTimeout(cap); done({ k, code: null, signal: null, error: String(e?.message ?? e) }); over(); });
  child.on('exit', (code, signal) => { if (cap) clearTimeout(cap); done({ k, code, signal }); over(); });
}
