import { requireThat } from '../contracts.js';
import { LANE_COUNT, MAX_VEHICLES, MAX_TICK } from '../device/workload.js';
import { hex } from './elf.js';

const MAGIC = Buffer.from('GATEOBS1');
export const HEADER_BYTES = 40;
export const FRAME_BYTES = 48;
const MAX_EVENTS = MAX_VEHICLES * 4 + 1;
export const MAX_TRACE_BYTES = HEADER_BYTES + FRAME_BYTES * (MAX_EVENTS + 1);

function wire(test, message, details) {
  requireThat(test, 'TRACE', message, details);
}

function readHeader(bytes) {
  wire(Buffer.isBuffer(bytes), 'Observation must be a binary buffer');
  wire(bytes.length >= HEADER_BYTES + FRAME_BYTES && bytes.length <= MAX_TRACE_BYTES,
    'Observation length outside capture bounds', { length: bytes.length });
  wire((bytes.length - HEADER_BYTES) % FRAME_BYTES === 0, 'Incomplete observation frame');
  wire(bytes.subarray(0, 8).equals(MAGIC), 'Observation header magic mismatch');
  wire(bytes.readUInt16LE(8) === 1 && bytes.readUInt16LE(10) === FRAME_BYTES,
    'Unsupported observation protocol');
  wire(bytes.readUInt32LE(12) === 0 && bytes.readUInt32LE(28) === 0
    && bytes.readBigUInt64LE(32) === 0n, 'Unknown observation header flags');
  const bias = bytes.readBigUInt64LE(16);
  const pid = bytes.readUInt32LE(24);
  wire(bias > 0n && bias % 4096n === 0n && pid > 0, 'Invalid child image binding');
  return { bias, pid };
}

function unpack(bytes, start, expected) {
  const frame = bytes.subarray(start, start + FRAME_BYTES);
  const sequence = frame.readUInt32LE(0);
  wire(sequence === expected, 'Observation frame reordered or missing', { expected, sequence });
  wire(frame.readUInt32LE(4) === 0 && frame.readUInt32LE(28) === 0
    && frame.readBigUInt64LE(40) === 0n, 'Unknown observation frame flags', { sequence });
  const pc = frame.readBigUInt64LE(8);
  const vehicle = frame.readUInt32LE(16);
  const lane = frame.readUInt32LE(20);
  const value = frame.readInt32LE(24);
  const rawTick = frame.readBigUInt64LE(32);
  wire(rawTick <= BigInt(MAX_TICK), 'Tick is outside the observation timebase', { sequence });
  return { sequence, pc, vehicle, lane, value, tick: Number(rawTick) };
}

function verifyRegisters(frame, site) {
  const { vehicle, lane, value, sequence } = frame;
  if (site === 'cutoff') {
    wire(vehicle === 0 && lane === LANE_COUNT && value === 0, 'Invalid cutoff registers', { sequence });
    return;
  }
  wire(vehicle > 0 && vehicle <= 999_999 && lane < LANE_COUNT,
    'Invalid event identity registers', { sequence });
  const upper = site === 'request' ? 1 : site === 'queue' ? MAX_VEHICLES - 1 : 8;
  wire(value >= 0 && value <= upper, 'Event register outside probe domain', { sequence, site });
}

export function decodeTrace(bytes, elf) {
  const { bias, pid } = readHeader(bytes);
  const events = [];
  let exit;
  for (let start = HEADER_BYTES; start < bytes.length; start += FRAME_BYTES) {
    const frame = unpack(bytes, start, events.length);
    if (frame.pc === 0n) {
      wire(start + FRAME_BYTES === bytes.length && frame.vehicle === 0
        && frame.lane === 0 && frame.tick === 0 && frame.value >= 0 && frame.value <= 255,
      'Invalid or nonterminal child exit frame', { sequence: frame.sequence });
      exit = { sequence: frame.sequence, status: frame.value };
      break;
    }
    const location = elf.resolve(frame.pc, bias);
    verifyRegisters(frame, location.site);
    events.push({ ...frame, ...location });
  }
  wire(exit, 'Child exit frame is missing');
  return { pid, bias: hex(bias), events, exit };
}
