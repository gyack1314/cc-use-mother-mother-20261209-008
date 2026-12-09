import { requireThat } from '../contracts.js';
import { LANE_COUNT, validateWorkload } from '../device/workload.js';

function check(test, message, event, extra = {}) {
  requireThat(test, 'STATE', message, {
    sequence: event?.sequence,
    site: event?.site,
    vehicle: event?.vehicle,
    tick: event?.tick,
    ...extra,
  });
}

function observation(event) {
  return {
    sequence: event.sequence,
    pc: event.pc,
    offset: event.offset,
    symbol: event.symbol,
    tick: event.tick,
    register: event.value,
  };
}

class Lane {
  constructor(index, capacity) {
    this.index = index;
    this.capacity = capacity;
    this.active = new Map();
    this.waiting = [];
    this.peak = 0;
    this.completed = 0;
    this.queued = 0;
  }

  nextClose() {
    let next;
    for (const vehicle of this.active.values()) {
      if (!next || vehicle.due < next.due
          || (vehicle.due === next.due && vehicle.order < next.order)) {
        next = vehicle;
      }
    }
    return next;
  }

  enqueue(vehicle, event) {
    const position = event.value;
    check(this.active.size === this.capacity, 'Queue inserted with idle capacity', event);
    check(position <= this.waiting.length, 'Reported queue slot does not exist', event);
    const earlierPeer = this.waiting.findIndex((queued, index) => {
      return index >= position && queued.priority === vehicle.priority;
    });
    check(earlierPeer === -1, 'Queue entry overtook an earlier equal-priority request', event);
    this.waiting.splice(position, 0, vehicle);
    this.queued++;
    vehicle.queued = observation(event);
    vehicle.state = 'waiting';
  }

  open(vehicle, event, isPromotion) {
    check(this.active.size < this.capacity, 'Observed capacity exceeded', event, {
      actual: this.active.size + 1,
      allowed: this.capacity,
    });
    if (isPromotion) {
      check(this.waiting[0] === vehicle, 'Grant skipped the observed queue head', event, {
        head: this.waiting[0]?.id,
      });
      this.waiting.shift();
    } else {
      check(this.waiting.length === 0, 'New request received a grant ahead of queued requests', event);
    }
    check(event.value === this.active.size + 1,
      'Grant register disagrees with in-flight count', event, { reported: event.value });
    this.active.set(vehicle.id, vehicle);
    this.peak = Math.max(this.peak, this.active.size);
    vehicle.due = event.tick + vehicle.service;
    vehicle.opened = observation(event);
    vehicle.state = 'active';
  }

  close(vehicle, event) {
    check(this.active.get(vehicle.id) === vehicle, 'Release without a live permit', event);
    check(vehicle.due === event.tick, 'Release does not match its service interval', event,
      { expectedTick: vehicle.due });
    check(event.value === this.active.size - 1,
      'Release register disagrees with in-flight count', event, { reported: event.value });
    this.active.delete(vehicle.id);
    this.completed++;
    vehicle.closed = observation(event);
    vehicle.state = 'released';
    return this.waiting[0];
  }

  report() {
    return {
      lane: this.index,
      capacity: this.capacity,
      peak: this.peak,
      completed: this.completed,
      queued: this.queued,
      openAtCutoff: [...this.active.keys()],
      waitingAtCutoff: this.waiting.map(vehicle => vehicle.id),
    };
  }
}

function vehicleReport(vehicle, cutoff) {
  const elapsedWait = (vehicle.opened?.tick ?? cutoff) - vehicle.at;
  return {
    id: vehicle.id,
    lane: vehicle.lane,
    at: vehicle.at,
    service: vehicle.service,
    priority: vehicle.priority,
    state: vehicle.state,
    wait: vehicle.opened ? { ticks: elapsedWait, exact: true } : { ticks: elapsedWait, exact: false },
    cycleTicks: vehicle.closed ? vehicle.closed.tick - vehicle.at : null,
    request: vehicle.requested,
    queue: vehicle.queued ?? null,
    grant: vehicle.opened ?? null,
    release: vehicle.closed ?? null,
  };
}

class Reconstruction {
  constructor(workload) {
    this.workload = workload;
    this.lanes = workload.capacity.map((capacity, index) => new Lane(index, capacity));
    this.vehicles = new Map(workload.vehicles.map((vehicle, order) => {
      return [vehicle.id, { ...vehicle, order, state: 'expected' }];
    }));
    this.arrivals = 0;
    this.lastTick = 0;
    this.awaiting = null;
    this.cutoff = null;
  }

  nextDeparture() {
    let next;
    for (const lane of this.lanes) {
      const candidate = lane.nextClose();
      if (candidate && (!next || candidate.due < next.due
          || (candidate.due === next.due && candidate.order < next.order))) {
        next = candidate;
      }
    }
    return next;
  }

  request(vehicle, event) {
    const expected = this.workload.vehicles[this.arrivals];
    check(expected?.id === vehicle.id, 'Request not in input order', event, { expected: expected?.id });
    check(event.tick === vehicle.at && event.value === vehicle.priority,
      'Request disagrees with workload', event);
    const due = this.nextDeparture();
    check(!due || due.due > event.tick, 'A due release was skipped before the next request', event,
      { precedingVehicle: due?.id });
    this.arrivals++;
    vehicle.requested = observation(event);
    vehicle.state = 'requested';
    const lane = this.lanes[vehicle.lane];
    this.awaiting = {
      tick: event.tick,
      site: lane.active.size < lane.capacity ? 'open' : 'queue',
      vehicle,
      promotion: false,
    };
  }

  finalize(event) {
    check(event.vehicle === 0 && event.lane === LANE_COUNT, 'Cutoff does not refer to the observation window', event);
    check(event.tick === this.workload.cutoff, 'Capture ended at the wrong tick', event);
    check(this.arrivals === this.vehicles.size, 'Some input requests were never observed', event);
    const due = this.nextDeparture();
    check(!due || due.due > event.tick, 'Evidence ended with a due release unobserved', event,
      { precedingVehicle: due?.id });
    this.cutoff = observation(event);
  }

  readAwaiting(event, vehicle, lane) {
    const { tick, site, vehicle: anticipated, promotion } = this.awaiting;
    check(event.tick === tick && event.site === site && vehicle === anticipated,
      'Expected immediate decision was not observed', event, {
        expected: { tick, site, vehicle: anticipated.id },
      });
    this.awaiting = null;
    if (site === 'queue') {
      lane.enqueue(vehicle, event);
    } else {
      lane.open(vehicle, event, promotion);
    }
  }

  release(event, vehicle, lane) {
    const due = this.nextDeparture();
    const nextArrival = this.workload.vehicles[this.arrivals];
    check(
      due === vehicle && (!nextArrival || event.tick <= nextArrival.at),
      'Release is inconsistent with pending controller work',
      event,
      { headRelease: due?.id, nextArrival: nextArrival?.id },
    );
    const promoted = lane.close(vehicle, event);
    if (promoted) {
      this.awaiting = { tick: event.tick, site: 'open', vehicle: promoted, promotion: true };
    }
  }

  read(event) {
    check(!this.cutoff, 'Activity observed after controller cutoff', event);
    check(event.tick >= this.lastTick && event.tick <= this.workload.cutoff,
      'Observation time is reversed or beyond cutoff', event, { previousTick: this.lastTick });
    this.lastTick = event.tick;
    if (event.site === 'cutoff') {
      check(!this.awaiting, 'Capture ended before an immediate decision', event);
      this.finalize(event);
      return;
    }
    const vehicle = this.vehicles.get(event.vehicle);
    check(vehicle?.lane === event.lane, 'Probe references an unknown vehicle or another lane', event);
    const lane = this.lanes[vehicle.lane];
    if (this.awaiting) {
      this.readAwaiting(event, vehicle, lane);
    } else if (event.site === 'request') {
      this.request(vehicle, event);
    } else if (event.site === 'close') {
      this.release(event, vehicle, lane);
    } else {
      check(false, 'Isolated grant or queue observation', event);
    }
  }

  report() {
    check(this.cutoff, 'Successful child exited without an observed cutoff');
    return {
      cutoff: this.cutoff,
      lanes: this.lanes.map(lane => lane.report()),
      vehicles: [...this.vehicles.values()].map(vehicle => vehicleReport(vehicle, this.workload.cutoff)),
    };
  }
}

export function reconstruct(workload, trace) {
  check(trace.exit.status === 0, 'Cannot reconstruct a failed child observation', undefined,
    { status: trace.exit.status });
  const session = new Reconstruction(validateWorkload(workload));
  for (const event of trace.events) session.read(event);
  return session.report();
}
