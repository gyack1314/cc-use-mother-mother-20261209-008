import { integer, requireThat } from '../contracts.js';

function difference(before, after, tolerance) {
  const oldWait = before.wait;
  const newWait = after.wait;
  if (oldWait.exact && newWait.exact) {
    const ticks = newWait.ticks - oldWait.ticks;
    return {
      kind: ticks > tolerance ? 'slower' : ticks < -tolerance ? 'faster' : 'within-tolerance',
      exact: true,
      ticks,
    };
  }
  if (!oldWait.exact && newWait.exact) {
    const improvement = oldWait.ticks - newWait.ticks;
    if (improvement > tolerance) {
      return { kind: 'faster', exact: false, atLeast: improvement };
    }
  }
  if (oldWait.exact && !newWait.exact) {
    const regression = newWait.ticks - oldWait.ticks;
    if (regression > tolerance) {
      return { kind: 'slower', exact: false, atLeast: regression };
    }
  }
  return { kind: 'undetermined', exact: false };
}

function reference(vehicle) {
  return {
    state: vehicle.state,
    wait: vehicle.wait,
    request: vehicle.request,
    queue: vehicle.queue,
    grant: vehicle.grant,
    release: vehicle.release,
  };
}

function initialCounts() {
  return { slower: 0, faster: 0, 'within-tolerance': 0, undetermined: 0 };
}

function verdict(counts) {
  if (counts.slower && counts.faster) return 'mixed';
  if (counts.slower) return 'regression';
  if (counts.faster) return 'improvement';
  if (counts.undetermined) return 'inconclusive';
  return 'equivalent';
}

function laneDifference(oldLane, newLane, vehicles) {
  const count = initialCounts();
  for (const vehicle of vehicles) {
    if (vehicle.lane === oldLane.lane) count[vehicle.change.kind]++;
  }
  return {
    lane: oldLane.lane,
    capacity: oldLane.capacity,
    verdict: verdict(count),
    count,
    completed: { before: oldLane.completed, after: newLane.completed },
    waiting: { before: oldLane.waitingAtCutoff, after: newLane.waitingAtCutoff },
    peak: { before: oldLane.peak, after: newLane.peak },
  };
}

export function compareObservations(before, after, rawTolerance = 0) {
  const tolerance = integer(rawTolerance, 0, 100_000, 'tolerance', 'COMPARISON');
  requireThat(before.workloadSha256 === after.workloadSha256,
    'COMPARISON', 'Observation workloads are different',
    { before: before.workloadSha256, after: after.workloadSha256 });
  requireThat(before.id !== after.id, 'COMPARISON', 'Choose two distinct observations');
  const count = initialCounts();
  const vehicles = before.diagnosis.vehicles.map((old, index) => {
    const current = after.diagnosis.vehicles[index];
    requireThat(current?.id === old.id && current?.lane === old.lane,
      'COMPARISON', 'Observation vehicles could not be paired');
    const change = difference(old, current, tolerance);
    count[change.kind]++;
    return {
      id: old.id,
      lane: old.lane,
      priority: old.priority,
      change,
      before: reference(old),
      after: reference(current),
    };
  });
  const lanes = before.diagnosis.lanes.map((lane, index) => {
    return laneDifference(lane, after.diagnosis.lanes[index], vehicles);
  });
  return {
    schema: 1,
    before: { id: before.id, revision: before.revision, buildId: before.buildId },
    after: { id: after.id, revision: after.revision, buildId: after.buildId },
    workloadSha256: before.workloadSha256,
    tolerance,
    verdict: verdict(count),
    complete: count.undetermined === 0,
    count,
    lanes,
    vehicles,
  };
}
