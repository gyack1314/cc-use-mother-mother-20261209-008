import { canonical, fields, integer, parseJson, readLimited, requireThat, sha256 } from '../contracts.js';

export const LANE_COUNT = 2;
export const MAX_VEHICLES = 128;
export const MAX_TICK = 100_000;
export const MAX_SERVICE = 10_000;
export const MAX_WORKLOAD_BYTES = 64 * 1024;

function parseCapacity(raw) {
  requireThat(
    Array.isArray(raw) && raw.length === LANE_COUNT,
    'WORKLOAD',
    'Provide one capacity per lane',
  );
  return raw.map((value, index) => integer(value, 1, 8, `capacity[${index}]`, 'WORKLOAD'));
}

function parseVehicle(raw, index, cutoff, previous) {
  const label = `vehicles[${index}]`;
  fields(raw, ['id', 'lane', 'at', 'service', 'priority'], label, 'WORKLOAD');
  const id = integer(raw.id, 1, 999_999, `${label}.id`, 'WORKLOAD');
  const lane = integer(raw.lane, 0, LANE_COUNT - 1, `${label}.lane`, 'WORKLOAD');
  const at = integer(raw.at, previous.at, cutoff, `${label}.at`, 'WORKLOAD');
  const service = integer(raw.service, 1, MAX_SERVICE, `${label}.service`, 'WORKLOAD');
  const priority = integer(raw.priority, 0, 1, `${label}.priority`, 'WORKLOAD');
  return { id, lane, at, service, priority };
}

export function validateWorkload(raw) {
  fields(raw, ['schema', 'capacity', 'cutoff', 'vehicles'], 'workload', 'WORKLOAD');
  integer(raw.schema, 1, 1, 'schema', 'WORKLOAD');
  const capacity = parseCapacity(raw.capacity);
  const cutoff = integer(raw.cutoff, 0, MAX_TICK, 'cutoff', 'WORKLOAD');
  requireThat(
    Array.isArray(raw.vehicles) && raw.vehicles.length >= 1 && raw.vehicles.length <= MAX_VEHICLES,
    'WORKLOAD',
    'Vehicle count outside the observation capacity',
    { max: MAX_VEHICLES },
  );
  const seen = new Set();
  const vehicles = [];
  for (const [index, vehicle] of raw.vehicles.entries()) {
    const parsed = parseVehicle(vehicle, index, cutoff, vehicles.at(-1) ?? { at: 0 });
    requireThat(!seen.has(parsed.id), 'WORKLOAD', 'Repeated vehicle ID', { id: parsed.id });
    seen.add(parsed.id);
    vehicles.push(Object.freeze(parsed));
  }
  return Object.freeze({
    schema: 1,
    capacity: Object.freeze(capacity),
    cutoff,
    vehicles: Object.freeze(vehicles),
  });
}

export async function loadWorkload(path) {
  const raw = parseJson(await readLimited(path, MAX_WORKLOAD_BYTES), 'workload');
  return validateWorkload(raw);
}

export function workloadDigest(workload) {
  return sha256(canonical(validateWorkload(workload)));
}

export function nativeInput(workload) {
  const { capacity, cutoff, vehicles } = validateWorkload(workload);
  const header = [vehicles.length, capacity[0], capacity[1], cutoff].join(' ');
  return [header, ...vehicles.map(vehicle => {
    const { id, lane, at, service, priority } = vehicle;
    return [id, lane, at, service, priority].join(' ');
  }), ''].join('\n');
}
