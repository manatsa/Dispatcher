// Decides whether a picked folder can run a job, and walks it to ready: git-init, an initial or
// setup commit, and setup itself are driven off the state this returns. It never throws the engine's
// raw "no factory" error at the renderer — it returns a named state the New-job dialog drives off.
//
// The engine's `git` (hooks, signing and fsmonitor off) and `flowsOf` (the execution-equivalent
// workflow validator — it runs sound() and the same works() check a real run uses) are injected,
// so this stays testable against scratch repos and carries no path to the packaged engine.
import fs from 'node:fs';
import path from 'node:path';

// Dependency / build directories never swept into a "commit everything", whatever the project's
// .gitignore says. Mirrors the engine's SKIP_DIRS; kept local so this file needs no engine import.
const DEP_DIRS = ['node_modules', 'vendor', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__', '.next', 'coverage', 'Pods', '.turbo'];
const NO_DEPS = DEP_DIRS.map((d) => `:(exclude)${d}`);

// A path that looks like a credential or private key, held back from the commit and reported. Matches
// on the file's own name (and a few secret directories), not any segment that merely contains "secret",
// so src/secrets/ and .env.example are committed while .env, keys and credentials files are not.
export function isSecret(p) {
  if (/(^|\/)\.(aws|ssh|gnupg)\//.test(p)) return true;
  const base = p.split('/').pop();
  if (/^\.env(\.|$)/.test(base) && !/\.(example|sample|samples|template|templates|dist|defaults?)$/.test(base)) return true;
  if (base === '.envrc' || /(^|[.])env$/.test(base)) return true; // .envrc, prod.env
  if (/\.(pem|key|p12|pfx|keystore|jks|ppk|asc)$/i.test(base)) return true;
  if (/(^|[._-])(id_(rsa|dsa|ecdsa|ed25519)|deploy_key)$/.test(base)) return true;
  if (/_key$/.test(base) && !/\.pub$/.test(base)) return true;
  if (/\.tfvars$/.test(base)) return true;
  if (/(adminsdk|service-account)[^/]*\.json$/i.test(base)) return true;
  if (/^credentials$/.test(base) || /credentials[^/]*\.(json|ya?ml|ini)$/i.test(base)) return true;
  return false;
}

const run = (git, root, args, opts) => git(root, args, opts);
const line = (r) => (r.stdout ?? '').trim();
const hasHead = (git, root) => run(git, root, ['rev-parse', '--verify', '-q', 'HEAD']).status === 0;

// The repository root of a picked folder and the sub-path it sits at, or null when it is not a repo.
// Resolves a job id to the project folder the job runs in, for authorizing the inspection tabs by id
// (never by a path the renderer supplies). `load` is the engine's run.load: it validates the id and
// throws on an unknown or path-like one. A job whose folder was moved or deleted is named, not a crash.
export function jobFolder(id, { load }) {
  const f = load(id).project;
  if (!f || !fs.existsSync(f)) throw new Error(`The project folder for this job is missing${f ? `: ${f}` : ''}.`);
  return f;
}

export function repoOf(folder, git) {
  const top = run(git, folder, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return null;
  return { root: line(top), subdir: line(run(git, folder, ['rev-parse', '--show-prefix'])).replace(/\/$/, '') };
}

// Classify a folder. Returns { git, root, subdir, head, dirty, factory, workflows, detail }.
// factory ∈ 'none' | 'faulty' | 'no-workflow' | 'ready' | null(not a git repo).
// The engine reads a working-tree factory even when it isn't committed, so an uncommitted factory
// classifies as 'ready': the job snapshots it at start, no commit forced. An unborn repo (head:false)
// can still be 'ready' here, but a job needs a first commit — the gate drives that off `head`.
export function classify(folder, { git, flowsOf }) {
  const repo = repoOf(folder, git);
  if (!repo) return { git: false, root: folder, subdir: '', head: false, dirty: false, factory: null, workflows: [] };
  const { root, subdir } = repo;
  const head = hasHead(git, root);
  const dirty = line(run(git, root, ['status', '--porcelain'])) !== '';
  const base = { git: true, root, subdir, head, dirty };
  try {
    const workflows = flowsOf(root);
    return { ...base, factory: workflows.length ? 'ready' : 'no-workflow', workflows };
  } catch (e) {
    const m = String(e?.message ?? e);
    const factory = /no factory/.test(m) ? 'none' : 'faulty';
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

const zsplit = (s) => (s ?? '').split('\0').filter(Boolean);

// The paths a "commit everything" would add, under the picked sub-tree only (never a sibling project
// elsewhere in the same repo), with dependency dirs and secret-looking files held back. Reads only.
export function commitPlan(folder, { git }) {
  const repo = repoOf(folder, git);
  if (!repo) throw new Error('not a git repository');
  const { root, subdir } = repo;
  const scope = subdir || '.';
  const raw = run(git, root, ['status', '--porcelain', '-z', '--untracked-files=all', '--', scope, ...NO_DEPS]).stdout ?? '';
  const parts = raw.split('\0');
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    paths.push(e.slice(3)); // "XY <path>"; in -z there is no " -> " — a rename's old path is a separate field
    if (/[RC]/.test(e.slice(0, 2)) && parts[i + 1] !== undefined) paths.push(parts[++i]);
  }
  const uniq = [...new Set(paths.filter(Boolean))];
  return { root, branch: line(run(git, root, ['symbolic-ref', '--short', '-q', 'HEAD'])) || 'main', include: uniq.filter((p) => !isSecret(p)), excluded: uniq.filter(isSecret) };
}

// git init a non-repo folder (on branch main). Caller re-classifies afterwards.
export function initRepo(folder, { git }) {
  const r = run(git, folder, ['init', '-b', 'main']);
  if (r.status !== 0) {
    const legacy = run(git, folder, ['init']); // older git without -b
    if (legacy.status !== 0) throw new Error(`git init failed: ${(legacy.stderr ?? '').trim() || line(legacy)}`);
  }
  return repoOf(folder, git);
}

// Commit the picked sub-tree (app + setup), with dependency dirs and secret-looking files held out of
// history even if they were already staged — the commit is scoped to exactly what we chose, not the
// whole index. Refused while a merge, rebase, cherry-pick, revert or an unresolved conflict is pending.
export function commit(folder, { git }, message) {
  const repo = repoOf(folder, git);
  if (!repo) throw new Error('not a git repository');
  const { root, subdir } = repo;
  if (inProgress(git, root)) throw new Error('A merge, rebase or unresolved conflict is in progress here. Finish or abort it first, then set up.');
  const head = hasHead(git, root);
  const scope = subdir || '.';
  const add = run(git, root, ['add', '-A', '--', scope, ...NO_DEPS]);
  if (add.status !== 0) throw new Error(`git add failed: ${(add.stderr ?? '').trim() || line(add)}`);
  // Only the picked sub-tree, never a dependency/build path and never a file already staged outside the
  // pick (a person's unrelated work). The preview scopes this way; the commit must too.
  const inScope = (p) => !subdir || p === subdir || p.startsWith(`${subdir}/`);
  const isDep = (p) => p.split('/').some((seg) => DEP_DIRS.includes(seg));
  const unstage = (ps) => ps.length && run(git, root, head ? ['reset', '-q', 'HEAD', '--', ...ps] : ['rm', '--cached', '-q', '--', ...ps]);
  const staged = zsplit(run(git, root, ['diff', '--cached', '--name-only', '-z']).stdout).filter((p) => inScope(p) && !isDep(p));
  const excluded = staged.filter(isSecret);
  const include = staged.filter((p) => !isSecret(p));
  unstage(excluded); // a secret is never committed — unstage it so it stays out of history
  if (!include.length) throw new Error('nothing to commit');
  let c;
  if (subdir) {
    // Name the picked files explicitly, so a file staged outside the pick stays staged and out of this
    // commit. The list is a sub-tree, so it stays small however large the rest of the project is.
    c = run(git, root, [...identity(git, root), 'commit', '--no-verify', '--no-gpg-sign', '-m', message, '--', ...include]);
  } else {
    // At the repo root the index (secrets now removed) is the whole pick; also drop any pre-staged
    // dependency/build files, then a plain commit — keeping the argument list small on a big project.
    unstage(zsplit(run(git, root, ['diff', '--cached', '--name-only', '-z']).stdout).filter(isDep));
    c = run(git, root, [...identity(git, root), 'commit', '--no-verify', '--no-gpg-sign', '-m', message]);
  }
  if (c.status !== 0) throw new Error(`git commit failed: ${(c.stderr ?? '').trim() || line(c)}`);
  return { head: line(run(git, root, ['rev-parse', 'HEAD'])), committed: include, excluded };
}

// true while any git operation is half-done, so its changes are never swept into a setup commit:
// a merge, cherry-pick or revert (marker refs), a rebase (marker dirs), or an unresolved conflict
// (unmerged index entries, e.g. from a conflicted `git stash pop` that leaves no MERGE_HEAD).
function inProgress(git, root) {
  for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) if (run(git, root, ['rev-parse', '-q', '--verify', ref]).status === 0) return true;
  const gd = line(run(git, root, ['rev-parse', '--absolute-git-dir'])) || path.join(root, '.git');
  if (['rebase-merge', 'rebase-apply'].some((d) => { try { return fs.existsSync(path.join(gd, d)); } catch { return false; } })) return true;
  return line(run(git, root, ['ls-files', '--unmerged'])) !== '';
}
