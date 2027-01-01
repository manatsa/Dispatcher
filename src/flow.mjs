// Takes a task along the steps of a workflow, one fresh worker for each, for as long as the steps are done by roles that make or read
// something. A step of anyone else, like merging or putting it live, is where it stops: that is for the person, or the agent that called us.
import fs from 'node:fs';
import path from 'node:path';
import { HOMES, KINDS, isFactory, readFactory } from './factory.mjs';
import { git, readInside } from './read.mjs';
import { crew, lastLine, load, note, place, said, standing, step } from './run.mjs';

const TIMES = 3; // the same step for one task: more of it means the plan is wrong, and not the work
export const NO_NEXT = 'did not say which step comes next'; // a worker ended its turn without finishing or naming the next step
export const RETRIES = 2; // in one drive, steps that end this way are re-run this many extra times in total before it waits for the person
// One role for a step. With several, the page doesn't say whether each of them does it or any one, so a person starts those.
// A step a worker can take: one role that edits or reviews, or two-or-more roles that ALL only read
// (a crew of reviewers run at once). A multi-role step where any role would write is not auto-workable.
const works = (flow, s) => s.by.length >= 1 && s.by.every((r) => flow.roles[r]?.edits || flow.roles[r]?.reviews) && (s.by.length === 1 || s.by.every((r) => reading(flow, s, r)));

/** The roles an agent can work as, and whether each only reads. */
export const teamOf = (roles) => Object.entries(roles).filter(([, r]) => r.edits || r.reviews).map(([id, r]) => ({ id, reads: !r.edits }));
/** How many agents a step runs at once: the reviewer count if it fans out as a crew, else 1. */
export const crewSize = (flow, at) => (at && at.by.length > 1 && at.by.every((r) => (flow.roles[r]?.edits || flow.roles[r]?.reviews) && reading(flow, at, r)) ? at.by.length : 1);
/** Who does a step without a person: `{ role, reads }`, or null. */
export const doerOf = (flow, id) => { const at = flow.steps.find((s) => s.id === id); return at && works(flow, at) ? { role: at.by[0], reads: reading(flow, at, at.by[0]) } : null; };

// The factory committed at a git ref, as the agents get it from their worktree. Null when that ref has none.
function fromRef(root, ref) {
  const show = (f) => { const r = git(root, ['show', '--no-textconv', `${ref}:${f}`], { maxBuffer: 1 << 26 }); return r.status === 0 ? r.stdout : ''; };
  const home = HOMES.find((h) => isFactory(show(`${h}/factory.json`)));
  if (!home) return null;
  const list = git(root, ['ls-tree', '-r', '-z', '--full-tree', ref, '--', `${home}/`]).stdout.split('\0').filter((l) => /^100/.test(l)).map((l) => l.slice(l.indexOf('\t') + home.length + 2)).filter((f) => /^(roles|workflows|extensions)\/[^/]+$/.test(f));
  return { home, factory: readFactory(list, (f) => show(`${home}/${f}`)) };
}
// The factory as it sits on disk, committed or not. Lets a project be listed and a job be set up
// before the person commits the setup — startManaged snapshots these same files onto HEAD for the run.
function fromDisk(root) {
  const home = HOMES.find((h) => isFactory(readInside(root, `${h}/factory.json`)));
  if (!home) return null;
  const list = KINDS.flatMap((k) => { try { return fs.readdirSync(path.join(root, home, k)).map((f) => `${k}/${f}`); } catch { return []; } })
    .filter((f) => { try { return fs.statSync(path.join(root, home, f)).isFile(); } catch { return false; } });
  return { home, factory: readFactory(list, (f) => readInside(root, `${home}/${f}`)) };
}
// The factory a job here follows: the one on disk (committed or not), else the one committed at HEAD.
// Disk wins so an added or edited factory takes effect without a commit — baseFor snapshots those same
// files onto HEAD for the run, so the worktree and this flow always come from the same source.
function committed(root) {
  const got = fromDisk(root) ?? fromRef(root, 'HEAD');
  if (!got) throw new Error('This project has no factory, so there is no workflow to follow. "dispatcher setup" makes one');
  return got;
}
const sound = ({ home, factory }) => { if (factory.problems.length) throw new Error(`The factory has a fault, so nobody can follow it: ${home}/${factory.problems[0].file}: ${factory.problems[0].message}`); };

/** The workflows an agent can begin here. It throws with the reason when there is none. */
export function flowsOf(root) {
  const all = committed(root);
  sound(all);
  const roleMap = Object.fromEntries(all.factory.roles);
  const flow = { roles: roleMap };
  const team = teamOf(roleMap);
  // The editing/reviewing roles a workflow's own worked steps name — what a job of it must seat,
  // unlike `team`, which is every such role in the factory. A 2-reviewer crew lists two, not three.
  const used = (w) => { const ids = new Set(); for (const s of w.steps) { if (!works(flow, s)) continue; for (const r of s.by) if (roleMap[r]?.edits || roleMap[r]?.reviews) ids.add(r); } return [...ids].map((id) => ({ id, reads: !roleMap[id].edits })); };
  return [...all.factory.workTypes].filter(([, w]) => w.steps.some((s) => works(flow, s))).map(([id, w]) => ({ id, name: w.name ?? id, does: w.does ?? '', team, roles: used(w) }));
}

/** The steps and roles as they are now, kept with the task: a worker that changes the pages doesn't change its own way. */
export function flowOf(root, name) {
  const { home, factory } = committed(root);
  const work = factory.workTypes.get(name);
  if (!work) throw new Error(`No workflow called ${name}. There are: ${[...factory.workTypes.keys()].join(', ') || 'none'}`);
  sound({ home, factory });
  const flow = { id: name, file: `${home}/${work.file}`, steps: work.steps.map(({ id, title, by, next, asks, reads, uses }) => ({ id, title, by, next, asks, reads, gate: uses.some((x) => factory.extensions.get(x)?.asks) })), roles: Object.fromEntries([...factory.roles.values()].map((r) => [r.id, { file: `${home}/${r.file}`, edits: r.edits, reviews: r.reviews }])) };
  if (!flow.steps.some((s) => works(flow, s))) throw new Error(`No step of ${name} is done by a role that edits or reviews`);
  return flow;
}

/** The workflows a project offers, each with the editing/reviewing roles a person assigns a worker to. For a screen that starts a job. */
export function workflowsOf(root) {
  const { factory } = committed(root);
  const edits = (b) => { const r = factory.roles.get(b); return r?.edits || r?.reviews; };
  const roles = [...factory.roles.values()].filter((r) => r.edits || r.reviews).map((r) => ({ id: r.id, reads: !r.edits }));
  return [...factory.workTypes.entries()]
    .filter(([, w]) => w.steps.some((s) => s.by.some(edits)))
    .map(([id, w]) => ({ id, name: w.name ?? id, does: w.does ?? '', roles }));
}

/** Where a task stands: the step that comes next, or why it stops there. What a person said or did is a step of its own. */
export function whereTo({ flow, steps: all }) {
  const steps = standing(all);
  const last = steps.at(-1);
  const some = (s) => s.by.some((r) => flow.roles[r]?.edits || flow.roles[r]?.reviews);
  const id = !last ? flow.steps.find(some).id : last.ok ? last.next ?? last.step : last.step;
  if (id === 'end') return { end: true };
  const at = flow.steps.find((s) => s.id === id);
  if (last?.ask) return { at, stop: `The ${last.role} needs an answer: ${last.ask}` };
  const asks = at.asks.length ? `, and asks ${at.asks.join('; ')}` : '';
  if (!works(flow, at)) return { at, stop: `"${at.title}" is for ${at.by.join(', ')}${asks}` };
  if (at.gate && !(last?.role === 'person' && last.step === id)) return { at, stop: `"${at.title}" uses something a person decides about first${asks}. "--next ${id}" is that person's yes` };
  const since = steps.slice(steps.findLastIndex((s) => s.role === 'person' || s.asked) + 1);
  if (since.filter((s) => s.ok && s.next && s.step === id).length >= TIMES) return { at, stuck: true, stop: `"${at.title}" was done ${TIMES} times and is still not through. Look at the plan before you go on` };
  return { at };
}

/** Puts on record what a person did or answered, so whoever goes on starts from there, also after a step that broke off. */
export function byPerson(run, { answer, next }) {
  const last = standing(run.steps).at(-1);
  const to = whereTo(run);
  if (last?.running) throw new Error(`${last.worker} is still at work on this task`);
  if (answer !== undefined) {
    if (!answer.trim()) throw new Error('The answer is empty');
    if (next === undefined && !last?.ask) throw new Error(run.steps.some((s) => s.answer === answer) ? 'This answer is saved already. Go on with --on <id> alone' : 'No question is open in this task. After a step you did yourself: --next <step>, with --answer for what the next one should know');
    if (next === undefined) return note(run, { step: last.step, next: last.step, question: last.ask, answer });
  }
  const ids = [...run.flow.steps.map((s) => s.id), 'end'];
  if (!ids.includes(next)) throw new Error(`No step called ${next}. There are: ${ids.join(', ')}`);
  return note(run, { step: to.at?.id ?? 'end', next, ...(answer === undefined ? {} : { said: answer }) });
}

/** The steps before the first one a worker can do. Whoever gave the task did them, and what they ask of a person may still be open. */
export function before(flow) {
  const n = flow.steps.findIndex((s) => s.by.some((r) => flow.roles[r]?.edits || flow.roles[r]?.reviews));
  return flow.steps.slice(0, n).map((s) => `"${s.title}"${s.asks.length ? `, where a person decides: ${s.asks.join('; ')}` : ''}`);
}
const words = (run, at, role) => `You are the ${role}. Read the project's instructions, then ${run.flow.roles[role].file}, which is your role, and ${run.flow.file}, which is how this work moves. Do only the step "${at.title}" of it. ${place(run)} Stay in this folder. Never push, never merge, never put anything live, and change no other branch.${reading(run.flow, at, role) ? ' You only read here: change no file and commit nothing.' : ' Commit there if you can; if that is refused, leave the files as they are.'}

The task:

${run.task}${run.steps.filter((s) => s.answer).map((s) => `\n\nThe person was asked: ${s.question}\nand decided: ${s.answer}`).join('')}${run.steps.filter((s) => s.asked && !s.only).map((s) => `\n\nThe person told the ${s.role}: ${s.asked}`).join('')}${told(run)}${at.asks.length ? `\n\nIn this step a person decides: ${at.asks.join('; ')}. Where that applies and nothing above settles it, ask before you act.` : ''}${before(run.flow).length && (at.id === run.flow.steps[before(run.flow).length].id || !run.steps.some((s) => s.role !== 'person' && s.ok && s.next)) ? `\n\nWhoever gave you this task did what comes before this step: ${before(run.flow).join('. ')}. Where the task needs such a decision and nothing above says it was made, ask before you act.` : ''}

Work in clear steps that can be followed: if you have a plan or to-do tool, lay out a short numbered plan before you start and keep it up to date as you finish each part, so progress can be measured.${run.steps.some((s) => s.step === at.id && !s.ok && s.why === NO_NEXT) ? '\n\nYou have ended this step before without finishing it or naming the next step. Finish it this time. If you truly cannot, end with an "Ask:" line saying exactly what you need from the person — never stop without one of the lines below.' : ''}

Your last message is the handover for the next worker, who knows only that: what is done or found, with lines, what you ran and what it printed, and what is open. You must end it with one last line, exactly one of these:
${at.next.map((n) => `Next: ${n.to}${n.when ? `   (${n.when})` : ''}`).join('\n')}
Ask: <one question>   (only when a person has to decide before anyone can go on)
Write that line without the part in brackets.${said(run.steps)}`;
// What a person did since the last worker, so nobody goes by a review that is out of date.
const told = ({ flow, steps }) => steps.slice(steps.findLastIndex((s) => s.role !== 'person') + 1).filter((s) => s.next && !s.answer).map((s) => `\n\nA person was at the step "${flow.steps.find((x) => x.id === s.step)?.title ?? s.step}" and sent the work on to "${s.next}"${s.said ? `, saying: ${s.said}` : ''}.`).join('');
/** Whether a role only reads at a step. */
export const reading = (flow, at, role) => at.reads || !flow.roles[role].edits;

// The last line a worker wrote, as one of the ways this step has.
const way = (at) => (text) => {
  const line = lastLine(text);
  const ask = /^ask: *(\S.*)$/i.exec(line)?.[1];
  const next = /^next: *([\p{L}\p{N} -]+?)\.?$/iu.exec(line)?.[1].toLowerCase().replace(/ +/g, '-');
  return ask ? { ask } : at.next.some((n) => n.to === next) ? { next } : { why: NO_NEXT };
};

/** Whether a step was a review: done by a role that reviews, and it changed nothing. */
export const isReview = (run, s) => (s.reads ?? true) && !!(run.flow?.roles[s.role]?.reviews ?? s.role === 'reviewer');

/** The steps a person can still talk to: the newest one of each role whose agent keeps its session. */
export const talkable = ({ steps }) => steps.filter((s, i) => s.session && !s.running && !steps.slice(i + 1).some((t) => t.role === s.role && t.session)).reverse();

const ONLY = /^only an answer\.?$/i;
/** Says something to the agent of a step, which goes on in its own session and in the same folder. It answers, or it changes something, and
 *  then the work moves on from its step like after any other. `workers` are the ones that are here now. */
export async function talk(run, { words: text, to, workers, tell }) {
  if (!text.trim()) throw new Error('Say something first');
  const now = run.steps.at(-1);
  if (now?.running) throw new Error(`${now.worker} is at work. A message can't reach it before it ends. Wait for it, or stop it`);
  const can = talkable(run);
  const s = to === undefined ? can[0] : can.find((x) => String(x.n) === to);
  if (!s) throw new Error(`No agent of this task can be asked${to === undefined ? '. Its session is kept only for Claude Code and Codex, started our own way' : ` as step ${to}. There are: ${can.map((x) => `${x.n} (${x.role}, ${x.worker})`).join(', ') || 'none'}`}`);
  const worker = workers.find((w) => w.name === s.worker && w.run.resume);
  if (!worker || !/^\w[\w-]*$/.test(s.session)) throw new Error(`${s.worker} is not here any more, and only that account has this session`);
  if (worker.agent !== s.agent) throw new Error(`${s.worker} is another agent now, so it has nothing of that session`);
  const at = run.flow?.steps.find((x) => x.id === s.step);
  const reads = s.reads ?? s.role === 'reviewer';
  const after = run.steps.filter((x) => x.n > s.n);
  const prompt = `The person who gave this task says to you:

${text.trim()}

You are still the ${s.role}, in the same folder and with the same limits: never push, never merge, never put anything live.${reads ? ' You only read here: change no file and commit nothing.' : ''}${said(after)}

If this needs no change${reads ? ' and your verdict stays' : ''}, answer in a few plain sentences and end with one last line, exactly "Only an answer". Otherwise do it. Your last message is then the handover for the next worker, who knows only that, and ends with one last line, exactly one of these:
${at ? `${at.next.map((n) => `Next: ${n.to}${n.when ? `   (${n.when})` : ''}`).join('\n')}\nAsk: <one question>` : reads ? 'Verdict: ready\nVerdict: not ready' : 'Done'}`;
  const judge = (words, { changed }) => {
    const last = lastLine(words);
    // What changed files was more than an answer, whatever it says.
    if (ONLY.test(last)) return changed ? { next: at?.next[0].to } : { only: true };
    if (at) return way(at)(words);
    const verdict = /^verdict: (ready|not ready)\.?$/i.exec(last)?.[1].toLowerCase();
    return !reads ? {} : verdict ? { verdict } : { why: 'did not say whether its verdict stays' };
  };
  tell({ worker, role: s.role, at });
  return step(run, worker, s.role, { mode: reads ? 'reviewer' : 'builder', text: prompt, judge, session: s.session, more: { step: s.step, reads: s.reads, asked: text.trim() } });
}

/** Goes on until a person is needed, a step fails or the end is reached. `pick(role, reads)` gives the worker, `tell` hears of each step. */
export async function follow(id, { pick, tell, gate, owner, capMinutes, permit, ready }) {
  for (;;) {
    await ready?.(id); // refresh what the next decision needs (e.g. stale account readings) — at the top, before the gate, never between the gate and the spawn
    const run = load(id);
    const to = whereTo(run);
    if (to.end || to.stop) return { run, ...to };
    // An orchestrator may hold the loop between steps (kill switch, budget, a permission to ask).
    const held = gate?.(run, to);
    if (held) return { run, at: to.at, paused: held };
    // A step whose `By:` names two or more roles that only read (reviewers) runs them at once as a crew,
    // but only when a self-driving owner holds the loop (drive). A plain `run` has no owner and no kill
    // switch over it, so it parks the step for a person rather than fanning out processes it can't manage.
    const multi = to.at.by.length > 1 && to.at.by.every((r) => (run.flow.roles[r]?.edits || run.flow.roles[r]?.reviews) && reading(run.flow, to.at, r));
    if (multi && owner == null) return { run, at: to.at, stop: `"${to.at.title}" is for ${to.at.by.join(', ')} — start it as a self-driving job to review in parallel` };
    if (multi) {
      const team = to.at.by.map((role) => ({ role, worker: pick(role, true), text: words(run, to.at, role) }));
      const barred = permit?.(team.map((t) => t.worker), to.at); // one call with the whole list, so each reviewer's account is reserved
      if (barred) return { run, at: to.at, paused: barred };
      for (const t of team) tell({ worker: t.worker, role: t.role, at: to.at });
      const s = await crew(run, team, { more: { step: to.at.id, reads: true }, judge: way(to.at), owner, cap: capMinutes?.(run) });
      tell({ worker: team[0].worker, role: team[0].role, at: to.at, done: s });
      if (!s.ok) return { run: load(id), at: to.at, failed: s, reads: true };
      continue;
    }
    const [role] = to.at.by;
    const reads = reading(run.flow, to.at, role);
    const worker = pick(role, reads);
    // An orchestrator may refuse or hold this invocation on its guardrails, now that the worker is known.
    const barred = permit?.(worker, to.at);
    if (barred) return { run, at: to.at, paused: barred };
    tell({ worker, role, at: to.at });
    const s = await step(run, worker, role, { mode: reads ? 'reviewer' : 'builder', text: words(run, to.at, role), judge: way(to.at), more: { step: to.at.id, reads }, owner, cap: capMinutes?.(run) });
    tell({ worker, role, at: to.at, done: s });
    if (!s.ok) return { run: load(id), at: to.at, failed: s, reads };
  }
}
