// Add or edit the workflows in a project's factory, from the New-job dialog. A project can have a
// factory with no workflow a job can run (a "guided" setup skips workflows, or a custom one names none),
// and this is how the app fixes that without the terminal: add a standard workflow, or edit one in place.
//
// Adding goes through the engine's create-only `planWorkflow` + `put`, so it never replaces a file and
// {{run}} is rendered. Editing is the one place the app writes over a file that is there — always an
// explicit person's save in the dialog, validated before it writes, and only ever a workflow page under
// the factory home. The engine's own invariant (only base.mjs writes, and never over a file) is unchanged.
//
// The engine pieces are injected (like readiness.mjs), so this stays testable against scratch repos.
import fs from 'node:fs';
import path from 'node:path';

// A workflow file name: a factory id (letters, digits, dashes, starting with a letter) and `.md`.
// Same id rule as factory.mjs, so a saved name is one the factory reader will accept.
const FILE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*\.md$/;
const idOf = (file) => file.slice(0, -3);

// The factory home on disk, or the default when none is set up yet.
export function homeOf(root, { readInside, HOMES, isFactory }) {
  return HOMES.find((h) => isFactory(readInside(root, `${h}/factory.json`))) ?? HOMES[0];
}

// The workflow pages a project has on disk now, whether or not a job can run them — listed from the
// directory, not flowsOf, since a faulty or non-runnable one is exactly what a person opens to edit.
export function listWorkflows(root, home, eng) {
  const dir = path.join(root, home, 'workflows');
  // A symlinked workflows folder or file (a cloned repo can carry one) must never let a read escape the
  // project: place() resolves real paths, like the save path and the engine's put, so a file that points
  // outside is dropped and its bytes never reach the renderer. lstat drops a symlink even without eng.
  const inside = (rel) => !eng?.place || eng.place(root, rel) !== 'outside';
  if (!inside(`${home}/workflows`)) return [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => FILE.test(f) && !fs.lstatSync(path.join(dir, f)).isSymbolicLink() && fs.statSync(path.join(dir, f)).isFile() && inside(`${home}/workflows/${f}`)); } catch { /* no workflows dir yet */ }
  // Real bytes, not the audit's line-truncated read: the editor must round-trip the file exactly.
  return names.sort().map((file) => ({ file, id: idOf(file), text: fs.readFileSync(path.join(dir, file), 'utf8') }));
}

// The standard workflows a person can add, for the add dropdown. Id, name and one line on what it does.
export function templateList({ DEFAULT }) {
  return [...DEFAULT.workTypes.entries()].map(([id, w]) => ({ id, name: w.name ?? id, does: w.does ?? '' }));
}

// Which workflow ids a job can actually run here now — so the dialog can say whether a save fixed it.
function runnable(root, { flowsOf }) {
  try { return new Set(flowsOf(root).map((w) => w.id)); } catch { return new Set(); }
}

// Add one standard workflow (and any role/extension page it names that is missing), create-only. Never
// replaces a file. Returns what was written, what was refused, and whether a job can now run that id.
export function addWorkflow(root, home, id, run, eng) {
  const files = eng.planWorkflow(root, home, run, id);
  const { done, refused } = eng.put(root, files);
  return { done: done.map((f) => f.file), refused: refused.map((f) => ({ file: f.file, error: f.error })), runs: runnable(root, eng).has(id) };
}

// Save the text of one workflow page, creating it or replacing it. Refuses a bad name, a path that
// leaves the workflows folder, a symlink, a stale edit (the file changed since it was opened), and any
// text that would make the factory faulty. `prev` is the text the editor loaded (null for a new file).
export function saveWorkflow(root, home, file, text, prev, eng) {
  if (typeof file !== 'string' || !FILE.test(file)) throw new Error('A workflow needs a file name of lowercase letters, numbers and dashes that starts with a letter, ending in .md');
  if (typeof text !== 'string') throw new Error('The workflow text is missing');
  const dir = path.join(root, home, 'workflows');
  const target = path.join(dir, file);
  // Keep the write inside the project, parents included: a symlinked home or workflows folder (a cloned
  // repo can carry one) must never let a save escape. place() resolves real paths, like the engine's put.
  for (const folder of [home, `${home}/workflows`, `${home}/workflows/${file}`]) if (eng.place(root, folder) === 'outside') throw new Error('That workflow leads out of the project, so it is left as it is');
  const body = text.endsWith('\n') ? text : `${text}\n`;
  let had = null;
  try { if (fs.lstatSync(target).isSymbolicLink()) throw new Error('That workflow is a symbolic link, so it is left as it is'); had = fs.readFileSync(target, 'utf8'); } catch (e) { if (/symbolic link/.test(e.message)) throw e; /* no such file yet */ }
  if (had !== null && prev != null && had !== prev) throw new Error('This workflow changed on disk since you opened it. Re-open it and apply your change again.');
  // Validate the text as it would sit in the factory, before writing anything. The edited page uses the
  // exact bytes; other pages go through readInside — their truncation can't corrupt the one being saved.
  const rel = `workflows/${file}`;
  const list = eng.KINDS.flatMap((k) => { try { return fs.readdirSync(path.join(root, home, k)).filter((f) => fs.statSync(path.join(root, home, k, f)).isFile()).map((f) => `${k}/${f}`); } catch { return []; } });
  if (!list.includes(rel)) list.push(rel);
  const read = (f) => (f === rel ? body : eng.readInside(root, `${home}/${f}`));
  const problem = eng.readFactory(list, read).problems.find((p) => p.file === rel);
  if (problem) throw new Error(`That workflow has a fault, so it was not saved: ${problem.message}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(target, body);
  return { file, text: body, runs: runnable(root, eng).has(idOf(file)) };
}
