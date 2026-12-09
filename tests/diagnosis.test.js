import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { acquire } from '../src/device/capture.js';
import { loadWorkload, validateWorkload, nativeInput, workloadDigest } from '../src/device/workload.js';
import { createArchive } from '../src/evidence/archive.js';
import { inspectElf } from '../src/evidence/elf.js';
import { decodeTrace } from '../src/evidence/wire.js';
import { reconstruct } from '../src/diagnosis/reconstruct.js';
import { compareObservations } from '../src/diagnosis/compare.js';
import { traceWindow } from '../src/diagnosis/timeline.js';

const fixtures = new Map();
before(async () => {
  await Promise.all(['quiet', 'rush', 'cutoff'].map(async name => {
    const workload = await loadWorkload('fixtures/' + name + '.json');
    const snapshots = await Promise.all(['standard', 'priority'].map(revision => acquire(revision, workload)));
    fixtures.set(name, {
      workload,
      snapshots,
      reports: snapshots.map(snap => createArchive(snap).evidence),
    });
  }));
});

function route(report, id) {
  return report.diagnosis.vehicles.find(v => v.id === id);
}

function rushMutation(change) {
  const { workload, snapshots } = fixtures.get('rush');
  const { observed, image } = snapshots[0];
  const trace = decodeTrace(observed, inspectElf(image));
  change(trace.events);
  return () => reconstruct(workload, trace);
}

test('workload is canonical across property order and keeps simultaneous event order', () => {
  const original = fixtures.get('rush').workload;
  const reordered = {
    cutoff: original.cutoff,
    vehicles: original.vehicles.map(v => ({
      priority: v.priority, service: v.service, at: v.at, lane: v.lane, id: v.id,
    })),
    capacity: original.capacity,
    schema: 1,
  };
  assert.equal(workloadDigest(original), workloadDigest(reordered));
  const swap = structuredClone(reordered);
  [swap.vehicles[1], swap.vehicles[2]] = [swap.vehicles[2], swap.vehicles[1]];
  assert.notEqual(workloadDigest(original), workloadDigest(swap));
  assert.deepEqual(nativeInput(original).split('\n').slice(0, 4), [
    '5 1 2 24',
    '10 0 0 8 0',
    '11 0 1 7 0',
    '20 1 1 3 0',
  ]);
  assert.ok(Object.isFrozen(validateWorkload(original).vehicles[0]));
});

test('workload checks invalid profiles before native execution', () => {
  const example = fixtures.get('quiet').workload;
  assert.throws(() => validateWorkload({ ...example, extra: true }), /requires fields/);
  assert.throws(() => validateWorkload({ ...example, capacity: [1] }), /one capacity/);
  assert.throws(() => validateWorkload({ ...example, capacity: [0, 1] }), /capacity\[0\]/);
  assert.throws(() => validateWorkload({ ...example, cutoff: 0 }), /vehicles\[1\].at/);
  assert.throws(() => validateWorkload({ ...example, vehicles: [...example.vehicles, example.vehicles[2]] }), /Repeated/);
  assert.throws(() => validateWorkload({ ...example, vehicles: example.vehicles.toReversed() }), { code: 'WORKLOAD' });
  const zeroService = structuredClone(example);
  zeroService.vehicles[0].service = 0;
  assert.throws(() => validateWorkload(zeroService), /service/);
});

test('quiet and rush runs distinguish the same executable versions by work conditions', () => {
  const quiet = fixtures.get('quiet').reports;
  const rush = fixtures.get('rush').reports;
  assert.equal(quiet[0].buildId, rush[0].buildId);
  assert.equal(quiet[1].buildId, rush[1].buildId);
  assert.equal(compareObservations(...quiet).verdict, 'equivalent');
  assert.deepEqual(route(rush[0], 11).wait, { ticks: 7, exact: true });
  assert.deepEqual(route(rush[1], 11).wait, { ticks: 9, exact: true });
  assert.deepEqual(route(rush[0], 12).wait, { ticks: 13, exact: true });
  assert.deepEqual(route(rush[1], 12).wait, { ticks: 6, exact: true });
  assert.equal(route(rush[0], 12).queue.register, 1);
  assert.equal(route(rush[1], 12).queue.register, 0);
  const comparison = compareObservations(...rush);
  assert.equal(comparison.verdict, 'mixed');
  assert.equal(comparison.complete, true);
  assert.deepEqual(comparison.lanes.map(lane => lane.verdict), ['mixed', 'equivalent']);
  assert.deepEqual(comparison.count, {
    slower: 1, faster: 1, 'within-tolerance': 3, undetermined: 0,
  });
});

test('equal-time arrivals respect closures and a waiting head is promoted before new work', () => {
  const [standard] = fixtures.get('rush').reports;
  assert.equal(route(standard, 20).release.tick, 4);
  assert.equal(route(standard, 21).request.tick, 4);
  assert.ok(route(standard, 20).release.sequence < route(standard, 21).request.sequence);
  assert.equal(route(standard, 10).release.tick, route(standard, 11).grant.tick);
  assert.equal(route(standard, 10).release.sequence + 1, route(standard, 11).grant.sequence);
  assert.equal(route(standard, 20).release.register, 0);
  assert.equal(standard.diagnosis.lanes[0].completed, 3);
  assert.equal(standard.diagnosis.lanes[1].completed, 2);
});

test('valid-looking frames cannot hide earlier release, wrong in-flight count, or a skipped grant', () => {
  assert.throws(rushMutation(events => {
    events.find(e => e.site === 'open' && e.vehicle === 10).value = 0;
  }), /Grant register disagrees/);

  assert.throws(rushMutation(events => {
    events.find(e => e.site === 'close' && e.vehicle === 20).tick--;
  }), /Release does not match/);

  assert.throws(rushMutation(events => {
    const promoted = events.find(e => e.site === 'open' && e.vehicle === 11);
    promoted.vehicle = 12;
  }), /Expected immediate decision/);

  assert.throws(rushMutation(events => {
    const queued = events.find(e => e.site === 'queue' && e.vehicle === 11);
    queued.value = 1;
  }), /queue slot does not exist/);
});

test('rejects time travel, foreign lane, missing cutoff and trailing probe activity', () => {
  assert.throws(rushMutation(events => {
    events.find(e => e.vehicle === 12).lane = 1;
  }), /unknown vehicle or another lane/);
  assert.throws(rushMutation(events => events.pop()), /without an observed cutoff/);
  assert.throws(rushMutation(events => {
    events[4].tick = 0;
  }), /reversed/);
  assert.throws(rushMutation(events => {
    events.push(events[0]);
  }), /Activity observed after/);
});

test('comparison retains uncertainty when cutoff censors waits at the threshold', () => {
  const [before, after] = fixtures.get('cutoff').reports;
  assert.deepEqual(route(before, 11).wait, { ticks: 6, exact: true });
  assert.deepEqual(route(after, 11).wait, { ticks: 6, exact: false });
  assert.deepEqual(route(before, 12).wait, { ticks: 5, exact: false });
  assert.deepEqual(route(after, 12).wait, { ticks: 5, exact: true });
  assert.equal(route(after, 12).state, 'active');
  assert.equal(route(after, 12).cycleTicks, null);
  assert.deepEqual(after.diagnosis.lanes[0].waitingAtCutoff, [11]);
  const comparison = compareObservations(before, after);
  assert.equal(comparison.verdict, 'inconclusive');
  assert.equal(comparison.complete, false);
  assert.equal(comparison.count.undetermined, 2);
});

test('comparison applies tolerance and refuses incomparable workload or same archive', () => {
  const rush = fixtures.get('rush').reports;
  const quiet = fixtures.get('quiet').reports;
  assert.equal(compareObservations(...rush, 2).verdict, 'improvement');
  assert.equal(compareObservations(...rush, 7).verdict, 'equivalent');
  assert.equal(compareObservations(rush[1], rush[0], 2).verdict, 'regression');
  assert.throws(() => compareObservations(rush[0], quiet[0]), /workloads are different/);
  assert.throws(() => compareObservations(rush[0], rush[0]), /distinct observations/);
  assert.throws(() => compareObservations(...rush, -1), { code: 'COMPARISON' });
});

test('crossing an empty timeline window preserves ownership and observed queue order', () => {
  const [standard, priority] = fixtures.get('rush').reports;
  const quietSpan = traceWindow(standard, { from: 5, through: 7, lane: 0 });
  assert.deepEqual(quietSpan.events, []);
  assert.deepEqual(quietSpan.atEntry, [{ lane: 0, active: [10], waiting: [11, 12] }]);
  assert.deepEqual(quietSpan.atExit, quietSpan.atEntry);
  assert.equal(quietSpan.cutoff, null);
  const hitting = traceWindow(priority, { from: 8, through: 8, lane: 0 });
  assert.deepEqual(hitting.atEntry[0].waiting, [12, 11]);
  assert.deepEqual(hitting.events.map(e => [e.kind, e.vehicle, e.active, e.waiting]), [
    ['release', 10, 0, 2],
    ['grant', 12, 1, 1],
  ]);
  assert.deepEqual(hitting.atExit, [{ lane: 0, active: [12], waiting: [11] }]);
  assert.equal(traceWindow(standard).cutoff.tick, 24);
  assert.throws(() => traceWindow(standard, { from: 9, through: 8 }), { code: 'TIMELINE' });
});

test('multiple lane permits can be live at the same time and fully released in input order', async () => {
  const workload = validateWorkload({
    schema: 1,
    capacity: [2, 1],
    cutoff: 4,
    vehicles: [
      { id: 90, lane: 0, at: 0, service: 2, priority: 0 },
      { id: 91, lane: 0, at: 0, service: 2, priority: 0 },
      { id: 10, lane: 1, at: 0, service: 2, priority: 1 },
      { id: 92, lane: 0, at: 1, service: 2, priority: 0 },
    ],
  });
  const report = createArchive(await acquire('priority', workload)).evidence;
  assert.equal(report.diagnosis.lanes[0].peak, 2);
  assert.equal(report.diagnosis.lanes[0].completed, 3);
  assert.equal(report.diagnosis.lanes[1].peak, 1);
  assert.equal(route(report, 91).grant.register, 2);
  assert.equal(route(report, 92).grant.register, 2);
  const tickTwo = traceWindow(report, { from: 2, through: 2 });
  assert.deepEqual(tickTwo.events.map(e => [e.kind, e.vehicle]), [
    ['release', 90], ['grant', 92], ['release', 91], ['release', 10],
  ]);
});

test('maximum backlog can be observed without losing its last request or cutoff', async () => {
  const workload = validateWorkload({
    schema: 1,
    capacity: [1, 1],
    cutoff: 0,
    vehicles: Array.from({ length: 128 }, (_, index) => ({
      id: index + 1, lane: 0, at: 0, priority: 0, service: 1,
    })),
  });
  const evidence = createArchive(await acquire('standard', workload)).evidence;
  assert.equal(evidence.observations, 257);
  assert.deepEqual(evidence.diagnosis.lanes[0].openAtCutoff, [1]);
  assert.equal(evidence.diagnosis.lanes[0].waitingAtCutoff.length, 127);
  assert.equal(evidence.diagnosis.lanes[0].waitingAtCutoff.at(-1), 128);
  assert.equal(route(evidence, 128).queue.register, 126);
  assert.deepEqual(route(evidence, 128).wait, { ticks: 0, exact: false });
  assert.throws(() => validateWorkload({
    ...workload,
    vehicles: [...workload.vehicles, { ...workload.vehicles.at(-1), id: 129 }],
  }), /Vehicle count/);
});

test('an early cutoff can still prove a change using only a one-sided lower bound', async () => {
  const original = fixtures.get('cutoff').workload;
  const workload = validateWorkload({ ...original, cutoff: 9 });
  const pair = await Promise.all(['standard', 'priority'].map(async revision => {
    return createArchive(await acquire(revision, workload)).evidence;
  }));
  const delta = compareObservations(...pair);
  assert.deepEqual(delta.vehicles.find(v => v.id === 11).change,
    { kind: 'slower', exact: true, ticks: 1 });
  assert.deepEqual(delta.vehicles.find(v => v.id === 12).change,
    { kind: 'faster', exact: false, atLeast: 1 });
  const tolerated = compareObservations(...pair, 1);
  assert.equal(tolerated.vehicles.find(v => v.id === 12).change.kind, 'undetermined');
  assert.equal(tolerated.complete, false);
});
