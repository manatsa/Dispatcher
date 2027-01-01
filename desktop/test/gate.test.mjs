import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateFor } from '../src/main/gate.mjs';

test('gateFor offers a person gate its routes, an end a finish, and nothing else', () => {
  const run = { steps: [] };

  // A worker step is next: not the person's turn.
  assert.equal(gateFor(run, () => ({ at: { id: 'build', by: ['builder'] } })), null);
  // A step is running: never a gate.
  assert.equal(gateFor({ steps: [{ running: true }] }, () => ({ end: true })), null);

  // The workflow is done: sign it off.
  const end = gateFor(run, () => ({ end: true }));
  assert.deepEqual(end.options, [{ to: 'end', label: 'Sign off and finish' }]);

  // Parked at a person step with routes: each route is a button, labelled by its condition.
  const gate = gateFor(run, () => ({ stop: 'Publish is yours', at: { title: 'Publish', next: [{ to: 'ship', when: 'it is ready' }, { to: 'write', when: 'it needs work' }] } }));
  assert.equal(gate.title, 'Publish');
  assert.deepEqual(gate.options.map((o) => o.to), ['ship', 'write']);
  assert.equal(gate.options[0].label, 'it is ready');

  // A person step with no routes still lets the person finish.
  const bare = gateFor(run, () => ({ stop: true, at: { title: 'Sign off', next: [] } }));
  assert.deepEqual(bare.options, [{ to: 'end', label: 'Sign off and finish' }]);

  // A gate (a worker step needing the person's go-ahead): the "yes" runs that step, it does not route past it.
  const approve = gateFor(run, () => ({ stop: 'Build needs a yes', at: { id: 'build', title: 'Build', gate: true, next: [{ to: 'review' }] } }));
  assert.deepEqual(approve.options, [{ to: 'build', label: 'Approve — run “Build”' }]);
});
