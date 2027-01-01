// The person-gate a self-driving job is parked at: the step and the routes the person can send it down,
// or null when it is not at a gate (a worker is still to run, a step is running, or it is held/failed).
// whereTo is injected (like readiness.mjs and workflow.mjs) so this is testable without the packaged engine.
export function gateFor(run, whereTo) {
  if (run.steps.some((s) => s.running)) return null; // a worker is at work: not the person's turn
  const to = whereTo(run);
  if (to.end) return { title: 'Finish', why: 'The work is done — sign it off to close the job.', options: [{ to: 'end', label: 'Sign off and finish' }] };
  if (to.stop && to.at) {
    const why = typeof to.stop === 'string' ? to.stop : 'This step is yours to decide.';
    // A gate (a worker step that needs the person's go-ahead before it runs): the person's "yes" is to run
    // THAT step (--next <its id>), not to route past it. Offer approve, not the step's onward routes.
    if (to.at.gate) return { title: to.at.title, why, options: [{ to: to.at.id, label: `Approve — run “${to.at.title}”` }] };
    // A person step the person decides the route for: offer its routes (and a finish when it has none).
    const routes = (to.at.next ?? []).map((n) => ({ to: n.to, label: n.when ? String(n.when).slice(0, 120) : `Go to ${n.to}` }));
    return { title: to.at.title, why, options: routes.length ? routes : [{ to: 'end', label: 'Sign off and finish' }] };
  }
  return null; // a worker step is next, or the job is held/failed — not a person gate
}
