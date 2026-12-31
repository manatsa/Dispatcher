// Decides whether a picked folder can run a job, and walks it to ready: git-init, an initial or
// setup commit, and setup itself are driven off the state this returns. It never throws the engine's
// raw "no factory" error at the renderer — it returns a named state the New-job dialog drives off.
//
// The engine's `git` (hooks, signing and fsmonitor off) and `flowsOf` (the execution-equivalent
// workflow validator — it runs sound() and the same works() check a real run uses) are injected,
// so this stays testable against scratch repos and carries no path to the packaged engine.
import fs from 'node:fs';
import path from 'node:path';

// Files never swept into a "commit everything": credentials and keys that a project may hold
// uncommitted and that must not enter history. Dependency/build dirs are left to the project's
// .gitignore (setup writes one), which `git add` already honours.
const SECRET = /(^|\/)(\.env($|\.)|\.?(secret|secrets)|id_rsa|id_ed25519|id_ecdsa)|\.(pem|key|p12|pfx|keystore|jks)$|(^|\/)(credentials|service-account.*)\.json$/i;

const run = (git, root, args, opts) => git(root, args, opts);
const line = (r) => (r.stdout ?? '').trim();

// The repository root of a picked folder and the sub-path it sits at, or null when it is not a repo.
export function repoOf(folder, git) {
  const top = run(git, folder, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return null;
  return { root: line(top), subdir: line(run(git, folder, ['rev-parse', '--show-prefix'])) };
}

// Classify a folder. Returns { git, root, subdir, head, dirty, factory, workflows, detail }.
// factory ∈ 'none' | 'uncommitted' | 'faulty' | 'no-workflow' | 'ready' | null(before a commit exists).
export function classify(folder, { git, flowsOf }) {
  const repo = repoOf(folder, git);
  if (!repo) return { git: false, root: folder, subdir: '', head: false, dirty: false, factory: null, workflows: [] };
  const { root, subdir } = repo;
  const head = run(git, root, ['rev-parse', '--verify', '-q', 'HEAD']).status === 0;
  const dirty = line(run(git, root, ['status', '--porcelain'])) !== '';
  const base = { git: true, root, subdir, head, dirty };
  if (!head) return { ...base, factory: null, workflows: [] };
  try {
    const workflows = flowsOf(root);
    return { ...base, factory: workflows.length ? 'ready' : 'no-workflow', workflows };
  } catch (e) {
    const m = String(e?.message ?? e);
    const factory = /not committed yet/.test(m) ? 'uncommitted' : /no factory/.test(m) ? 'none' : 'faulty';
    return { ...base, factory, workflows: [], detail: m };
  }
}

// Commit identity for this one commit only, never written to any config. Uses the repo's own
// user.name/email when both are set, else a Dispatcher stand-in so a fresh machine can still commit.
function identity(git, root) {
  const name = line(run(git, root, ['config', 'user.name']));
  const email = line(run(git, root, ['config', 'user.email']));
  return name && email ? [] : ['-c', 'user.name=Dispatcher', '-c', 'user.email=dispatcher@localhost'];
}

// The paths a "commit everything" would add: every changed or untracked path git would stage
// (so .gitignore is already honoured), split into what gets committed and the secret-looking files
// held back. Reads only; stages nothing.
export function commitPlan(folder, { git }) {
  const repo = repoOf(folder, git);
  if (!repo) throw new Error('not a git repository');
  const { root } = repo;
  const raw = run(git, root, ['status', '--porcelain', '-z', '--untracked-files=all']).stdout ?? '';
  const paths = raw.split('\0').map((e) => e.slice(3)).filter(Boolean).map((p) => (p.includes(' -> ') ? p.split(' -> ')[1] : p));
  const include = paths.filter((p) => !SECRET.test(p));
  const excluded = paths.filter((p) => SECRET.test(p));
  return { root, branch: line(run(git, root, ['symbolic-ref', '--short', '-q', 'HEAD'])) || 'main', include, excluded };
}

// git init a non-repo folder (on branch main). Caller re-classifies afterwards.
export function initRepo(folder, { git }) {
  const r = run(git, folder, ['init', '-b', 'main']);
  if (r.status !== 0) {
    const legacy = run(git, folder, ['init']); // older git without -b
    if (legacy.status !== 0) throw new Error(`git init failed: ${line(legacy) || (legacy.stderr ?? '').trim()}`);
  }
  return repoOf(folder, git);
}

// Commit the non-secret changed paths with one message. Refuses while a merge or rebase is in
// progress (an unrelated half-done operation must not be swept into this commit). Returns the new HEAD.
export function commit(folder, { git }, message) {
  const { root, include, excluded } = commitPlan(folder, { git });
  if (inProgress(git, root)) throw new Error('A merge or rebase is in progress here. Finish or abort it first, then set up.');
  if (!include.length) throw new Error('nothing to commit');
  const add = run(git, root, ['add', '--', ...include]);
  if (add.status !== 0) throw new Error(`git add failed: ${(add.stderr ?? '').trim() || line(add)}`);
  const c = run(git, root, [...identity(git, root), 'commit', '--no-verify', '--no-gpg-sign', '-m', message]);
  if (c.status !== 0) throw new Error(`git commit failed: ${(c.stderr ?? '').trim() || line(c)}`);
  return { head: line(run(git, root, ['rev-parse', 'HEAD'])), committed: include, excluded };
}

// true while a merge or rebase is half-done, so its changes are never swept into a setup commit.
function inProgress(git, root) {
  if (run(git, root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0) return true;
  const gd = line(run(git, root, ['rev-parse', '--absolute-git-dir'])) || path.join(root, '.git');
  return ['rebase-merge', 'rebase-apply'].some((d) => { try { return fs.existsSync(path.join(gd, d)); } catch { return false; } });
}
