import { integer, requireThat } from '../contracts.js';
import { LANE_COUNT } from '../device/workload.js';

const EVENT_KINDS = [
  ['request', 'request'],
  ['queue', 'queue'],
  ['grant', 'grant'],
  ['release', 'release'],
];

function eventsFor(diagnosis, lane) {
  const events = [];
  for (const vehicle of diagnosis.vehicles) {
    if (lane !== undefined && vehicle.lane !== lane) continue;
    for (const [field, kind] of EVENT_KINDS) {
      const reference = vehicle[field];
      if (reference) {
        events.push({ ...reference, kind, lane: vehicle.lane, vehicle: vehicle.id });
      }
    }
  }
  events.sort((left, right) => left.sequence - right.sequence);
  return events;
}

function checkpoint(state) {
  return [...state.values()].map(lane => ({
    lane: lane.id,
    active: [...lane.active],
    waiting: [...lane.waiting],
  }));
}

function observe(state, event) {
  const lane = state.get(event.lane);
  if (event.kind === 'queue') {
    lane.waiting.splice(event.register, 0, event.vehicle);
  } else if (event.kind === 'grant') {
    if (lane.waiting[0] === event.vehicle) lane.waiting.shift();
    lane.active.add(event.vehicle);
  } else if (event.kind === 'release') {
    lane.active.delete(event.vehicle);
  }
}

export function traceWindow(evidence, options = {}) {
  const cutoff = evidence.diagnosis.cutoff;
  const from = integer(options.from ?? 0, 0, cutoff.tick, 'from', 'TIMELINE');
  const through = integer(options.through ?? cutoff.tick, from, cutoff.tick, 'through', 'TIMELINE');
  const lane = options.lane === undefined ? undefined :
    integer(options.lane, 0, LANE_COUNT - 1, 'lane', 'TIMELINE');
  const state = new Map(evidence.diagnosis.lanes
    .filter(entry => lane === undefined || entry.lane === lane)
    .map(entry => [entry.lane, { id: entry.lane, active: new Set(), waiting: [] }]));
  const events = [];
  let atEntry;
  for (const event of eventsFor(evidence.diagnosis, lane)) {
    if (event.tick > through) break;
    if (event.tick >= from && !atEntry) atEntry = checkpoint(state);
    observe(state, event);
    if (event.tick >= from) {
      const view = state.get(event.lane);
      events.push({ ...event, active: view.active.size, waiting: view.waiting.length });
    }
  }
  const atExit = checkpoint(state);
  if (!atEntry) atEntry = atExit;
  if (through === cutoff.tick) {
    for (const entry of atExit) {
      const final = evidence.diagnosis.lanes[entry.lane];
      requireThat(
        JSON.stringify(entry.active) === JSON.stringify(final.openAtCutoff)
          && JSON.stringify(entry.waiting) === JSON.stringify(final.waitingAtCutoff),
        'TIMELINE',
        'Window terminal state disagrees with reconstructed cutoff',
        { lane: entry.lane },
      );
    }
  }
  return {
    id: evidence.id,
    buildId: evidence.buildId,
    workloadSha256: evidence.workloadSha256,
    from,
    through,
    lane: lane ?? null,
    atEntry,
    events,
    atExit,
    cutoff: through === cutoff.tick ? cutoff : null,
  };
}
