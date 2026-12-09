import { digest, requireThat, sha256 } from '../contracts.js';

const HEADER = 64;
const PH_ENTRY = 56;
const SH_ENTRY = 64;
const SYM_ENTRY = 24;
const MAX_TABLE = 4096;
const PT_LOAD = 1;
const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHT_NOTE = 7;
const EXECUTABLE = 1;
const TEXT_FLAGS = 6n;
const BREAKPOINT = 0xcc;
export const PROBES = Object.freeze(['request', 'queue', 'open', 'close', 'cutoff']);

function elfCheck(test, message, details) {
  requireThat(test, 'ELF', message, details);
}

function region(bytes, offset, length, label) {
  elfCheck(
    offset >= 0n && length >= 0n && offset + length <= BigInt(bytes.length),
    `${label} extends beyond the ELF image`,
  );
  return bytes.subarray(Number(offset), Number(offset + length));
}

function table(bytes, offset, count, size, actual, label) {
  elfCheck(count > 0 && count <= MAX_TABLE && actual === size, `Invalid ${label} table dimensions`);
  return region(bytes, offset, BigInt(count * size), label);
}

function readHeader(bytes) {
  elfCheck(Buffer.isBuffer(bytes) && bytes.length >= HEADER, 'ELF header missing');
  elfCheck(bytes.subarray(0, 7).equals(Buffer.from([0x7f, 69, 76, 70, 2, 1, 1])),
    'Expected a little-endian ELF64 image');
  elfCheck(bytes.readUInt16LE(16) === 3 && bytes.readUInt16LE(18) === 62
    && bytes.readUInt32LE(20) === 1 && bytes.readUInt16LE(52) === HEADER,
    'Expected x86-64 position-independent ELF');
  return {
    programs: table(bytes, bytes.readBigUInt64LE(32), bytes.readUInt16LE(56),
      PH_ENTRY, bytes.readUInt16LE(54), 'program'),
    sections: table(bytes, bytes.readBigUInt64LE(40), bytes.readUInt16LE(60),
      SH_ENTRY, bytes.readUInt16LE(58), 'section'),
  };
}

function readSegments(bytes, programs) {
  const loads = [];
  for (let offset = 0; offset < programs.length; offset += PH_ENTRY) {
    const line = programs.subarray(offset, offset + PH_ENTRY);
    if (line.readUInt32LE(0) !== PT_LOAD) continue;
    const base = line.readBigUInt64LE(16);
    const fileOffset = line.readBigUInt64LE(8);
    const fileSize = line.readBigUInt64LE(32);
    const memSize = line.readBigUInt64LE(40);
    const align = line.readBigUInt64LE(48);
    elfCheck(fileSize <= memSize && fileSize > 0n, 'Invalid load segment size');
    elfCheck(align >= 4096n && (align & (align - 1n)) === 0n
      && base % align === fileOffset % align, 'Invalid load segment alignment');
    const data = region(bytes, fileOffset, fileSize, 'load segment');
    const flags = line.readUInt32LE(4);
    if (flags & EXECUTABLE) {
      elfCheck((flags & 2) === 0, 'Executable segment is writable');
      loads.push({ base, end: base + fileSize, data });
    }
  }
  elfCheck(loads.length > 0, 'Executable load segment missing');
  loads.sort((a, b) => (a.base < b.base ? -1 : a.base > b.base ? 1 : 0));
  for (let index = 1; index < loads.length; index++) {
    elfCheck(loads[index - 1].end <= loads[index].base, 'Executable load segments overlap');
  }
  return loads;
}

function readSections(bytes, sections) {
  const entries = [];
  for (let offset = 0; offset < sections.length; offset += SH_ENTRY) {
    const line = sections.subarray(offset, offset + SH_ENTRY);
    const type = line.readUInt32LE(4);
    const size = line.readBigUInt64LE(32);
    const start = line.readBigUInt64LE(24);
    entries.push({
      type,
      flags: line.readBigUInt64LE(8),
      address: line.readBigUInt64LE(16),
      size,
      link: line.readUInt32LE(40),
      stride: line.readBigUInt64LE(56),
      data: type === 8 ? null : region(bytes, start, size, 'section'),
    });
  }
  return entries;
}

function aligned(size) {
  return Math.ceil(size / 4) * 4;
}

function readBuildId(sections) {
  const ids = [];
  for (const { data, type } of sections) {
    if (type !== SHT_NOTE) continue;
    let cursor = 0;
    while (cursor < data.length) {
      elfCheck(cursor + 12 <= data.length, 'Truncated ELF note header');
      const nameLength = data.readUInt32LE(cursor);
      const valueLength = data.readUInt32LE(cursor + 4);
      const kind = data.readUInt32LE(cursor + 8);
      const nameStart = cursor + 12;
      const valueStart = nameStart + aligned(nameLength);
      cursor = valueStart + aligned(valueLength);
      elfCheck(cursor <= data.length, 'Truncated ELF note fields');
      const name = data.subarray(nameStart, nameStart + nameLength);
      if (kind === 3 && name.equals(Buffer.from([71, 78, 85, 0]))) {
        ids.push(data.subarray(valueStart, valueStart + valueLength).toString('hex'));
      }
    }
  }
  elfCheck(ids.length === 1, 'Expected a unique GNU build ID');
  return digest(ids[0], 'GNU build ID', 40);
}

function nameAt(strings, pointer) {
  elfCheck(pointer < strings.length, 'Invalid symbol name pointer');
  const end = strings.indexOf(0, pointer);
  elfCheck(end >= 0, 'Unterminated ELF symbol name');
  return strings.toString('utf8', pointer, end);
}

function findResume(loads, address, size, name) {
  const entry = loads.find(load => address >= load.base && address + size <= load.end);
  elfCheck(entry && size >= 2n && size <= 1024n, 'Invalid probe extent', { name });
  const start = Number(address - entry.base);
  const end = start + Number(size);
  const position = entry.data.indexOf(BREAKPOINT, start);
  elfCheck(
    position >= start && position + 1 < end,
    'Probe has no observable trap followed by a return instruction',
    { name },
  );
  const next = entry.data.indexOf(BREAKPOINT, position + 1);
  elfCheck(next === -1 || next >= end, 'Probe trap is ambiguous', { name });
  elfCheck(entry.data[position + 1] === 0xc3, 'Probe trap is not followed by a return', { name });
  return entry.base + BigInt(position + 1);
}

function readProbes(sections, loads) {
  const symbolTables = sections.filter(section => section.type === SHT_SYMTAB);
  elfCheck(symbolTables.length === 1, 'Unique full symbol table required');
  const sym = symbolTables[0];
  const strings = sections[sym.link];
  elfCheck(sym.stride === BigInt(SYM_ENTRY) && sym.data.length % SYM_ENTRY === 0
    && strings?.type === SHT_STRTAB, 'Invalid symbol table');
  const names = new Set();
  const probes = new Map();
  let revision;
  for (let offset = 0; offset < sym.data.length; offset += SYM_ENTRY) {
    const entry = sym.data.subarray(offset, offset + SYM_ENTRY);
    const name = nameAt(strings.data, entry.readUInt32LE(0));
    if (name !== 'gate_revision_marker' && !name.startsWith('gate_probe_')) continue;
    const section = sections[entry.readUInt16LE(6)];
    const address = entry.readBigUInt64LE(8);
    const size = entry.readBigUInt64LE(16);
    if (name === 'gate_revision_marker') {
      elfCheck(revision === undefined && (entry[4] & 15) === 1 && section?.data
        && size === 4n && (section.flags & 1n) === 0n
        && address >= section.address && address + size <= section.address + section.size,
      'Invalid compiled controller revision marker');
      revision = section.data.readUInt32LE(Number(address - section.address));
      continue;
    }
    const site = name.slice('gate_probe_'.length);
    elfCheck(PROBES.includes(site) && !names.has(site), 'Unknown or duplicate capture probe', { name });
    elfCheck((entry[4] & 15) === 2 && section && (section.flags & TEXT_FLAGS) === TEXT_FLAGS
      && address >= section.address && address + size <= section.address + section.size,
    'Capture probe must reside in executable code', { name });
    const resume = findResume(loads, address, size, name);
    elfCheck(!probes.has(resume), 'Capture probes share a runtime address', { name });
    names.add(site);
    probes.set(resume, { site, symbol: name, offset: resume });
  }
  elfCheck(names.size === PROBES.length, 'Capture probe table is incomplete');
  elfCheck(revision !== undefined, 'Compiled controller revision marker missing');
  return { probes, revision };
}

export function inspectElf(bytes) {
  const header = readHeader(bytes);
  const loads = readSegments(bytes, header.programs);
  const sections = readSections(bytes, header.sections);
  const { probes, revision } = readProbes(sections, loads);
  return {
    sha256: sha256(bytes),
    buildId: readBuildId(sections),
    revision,
    probes: [...probes.values()].map(probe => ({ ...probe, offset: hex(probe.offset) })),
    resolve(pc, bias) {
      elfCheck(
        bias > 0n && bias % 4096n === 0n && bias < 0x800000000000n
          && pc > bias && pc < 0x800000000000n,
        'Runtime address or load bias outside supported user mappings',
        { pc: hex(pc), bias: hex(bias) },
      );
      const result = probes.get(pc - bias);
      elfCheck(result, 'Runtime PC does not point to an observed trap in this ELF',
        { pc: hex(pc), bias: hex(bias), offset: hex(pc - bias) });
      return { ...result, pc: hex(pc), offset: hex(result.offset) };
    },
  };
}

export function hex(value) {
  return '0x' + value.toString(16);
}
