import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { buildIdentity, acquire } from '../src/device/capture.js';
import { loadWorkload } from '../src/device/workload.js';
import { inspectElf, PROBES } from '../src/evidence/elf.js';
import { decodeTrace, HEADER_BYTES, FRAME_BYTES } from '../src/evidence/wire.js';
import { createArchive, openArchive } from '../src/evidence/archive.js';

let standard, priority, elf;
before(async () => {
  const rush = await loadWorkload('fixtures/rush.json');
  [standard, priority] = await Promise.all([
    acquire('standard', rush),
    acquire('priority', rush),
  ]);
  elf = inspectElf(standard.image);
});

function frame(bytes, index) {
  const at = HEADER_BYTES + index * FRAME_BYTES;
  return bytes.subarray(at, at + FRAME_BYTES);
}

test('probe observations map relocation and register identities for actual child execution', () => {
  const trace = decodeTrace(standard.observed, elf);
  assert.ok(trace.pid > 0);
  assert.ok(BigInt(trace.bias) > 0n);
  assert.equal(BigInt(trace.bias) % 4096n, 0n);
  assert.equal(trace.exit.status, 0);
  assert.equal(trace.exit.sequence, trace.events.length);
  assert.deepEqual(new Set(trace.events.map(e => e.site)), new Set(PROBES));
  assert.deepEqual(trace.events.slice(0, 3).map(e => [e.site, e.vehicle, e.lane, e.value]), [
    ['request', 10, 0, 0],
    ['open', 10, 0, 1],
    ['request', 11, 0, 0],
  ]);
  for (const event of trace.events) {
    assert.equal(BigInt(event.pc) - BigInt(trace.bias), BigInt(event.offset));
    assert.equal(event.symbol, 'gate_probe_' + event.site);
  }
  assert.equal(trace.events.at(-1).site, 'cutoff');
  assert.equal(trace.events.at(-1).tick, 24);
});

test('same source revision reproduces the ELF even when execution is separate', async () => {
  const build = await buildIdentity('standard');
  assert.equal(build.buildId, elf.buildId);
  assert.equal(build.sha256, elf.sha256);
  assert.equal(Object.keys(build.probes).length, 5);
  const other = inspectElf(priority.image);
  assert.notEqual(other.buildId, build.buildId);
  assert.notEqual(other.sha256, build.sha256);
  assert.equal(other.revision, 2);
  assert.equal(elf.revision, 1);
});

test('refuses an unknown revision before executing any local file', async () => {
  await assert.rejects(acquire('../controller', standard.workload), { code: 'REVISION' });
  await assert.rejects(buildIdentity(''), { code: 'REVISION' });
});

test('matching bytes at a different symbol offset do not allow cross-image attribution', () => {
  const priorityElf = inspectElf(priority.image);
  assert.throws(() => decodeTrace(standard.observed, priorityElf), { code: 'ELF' });
  const changed = Buffer.from(standard.observed);
  const base = changed.readBigUInt64LE(16);
  changed.writeBigUInt64LE(base + 4096n, 16);
  assert.throws(() => decodeTrace(changed, elf), /Runtime PC/);
});

test('header validation handles wrong ABI, unsupported version and misaligned load bias', () => {
  const broken = Buffer.from(standard.observed);
  broken[0] = 0;
  assert.throws(() => decodeTrace(broken, elf), /magic/);
  broken[0] = standard.observed[0];
  broken.writeUInt16LE(2, 8);
  assert.throws(() => decodeTrace(broken, elf), /protocol/);
  broken.writeUInt16LE(1, 8);
  broken.writeBigUInt64LE(broken.readBigUInt64LE(16) + 1n, 16);
  assert.throws(() => decodeTrace(broken, elf), /image binding/);
  assert.throws(() => decodeTrace(Buffer.alloc(0), elf), /observation length/i);
});

test('frame sequence, register bounds and terminal structure are verified separately', () => {
  const missingBytes = standard.observed.subarray(0, standard.observed.length - 1);
  assert.throws(() => decodeTrace(missingBytes, elf), /Incomplete observation frame/);
  const missingExit = standard.observed.subarray(0, standard.observed.length - FRAME_BYTES);
  assert.throws(() => decodeTrace(missingExit, elf), /exit frame is missing/);

  const brokenOrder = Buffer.from(standard.observed);
  frame(brokenOrder, 2).writeUInt32LE(1);
  assert.throws(() => decodeTrace(brokenOrder, elf), /reordered or missing/);

  const badLane = Buffer.from(standard.observed);
  frame(badLane, 0).writeUInt32LE(2, 20);
  assert.throws(() => decodeTrace(badLane, elf), /identity registers/);

  const impossiblePriority = Buffer.from(standard.observed);
  frame(impossiblePriority, 0).writeInt32LE(9, 24);
  assert.throws(() => decodeTrace(impossiblePriority, elf), /outside probe domain/);

  const first = Buffer.from(standard.observed);
  frame(first, 0).fill(0);
  assert.throws(() => decodeTrace(first, elf), /nonterminal child exit/);
});

test('exit status with valid framing cannot be mistaken for complete evidence', () => {
  const changed = Buffer.from(standard.observed);
  const lastOffset = changed.length - FRAME_BYTES;
  changed.writeInt32LE(137, lastOffset + 24);
  assert.equal(decodeTrace(changed, elf).exit.status, 137);
  assert.throws(() => createArchive({ ...standard, observed: changed }), {
    code: 'STATE',
    message: 'Cannot reconstruct a failed child observation',
  });
});

test('ELF parser reports truncated or contradictory structural metadata', () => {
  const changed = Buffer.from(standard.image);
  changed.writeUInt16LE(40, 18);
  assert.throws(() => inspectElf(changed), /x86-64/);
  changed.writeUInt16LE(62, 18);
  changed.writeBigUInt64LE(2n ** 63n, 40);
  assert.throws(() => inspectElf(changed), /section extends/);
  const narrow = standard.image.subarray(0, 100);
  assert.throws(() => inspectElf(narrow), /extends beyond the ELF/);
});

test('archive revalidates build association instead of trusting the requested revision', () => {
  assert.throws(() => createArchive({ ...standard, revision: 'priority' }), /ELF marker/);
  const archive = createArchive(priority);
  const evidence = openArchive(archive.bytes, archive.id);
  assert.equal(evidence.revision, 'priority');
  assert.equal(evidence.observedSha256.length, 64);
  assert.equal(evidence.buildId, inspectElf(priority.image).buildId);
  assert.equal(evidence.workloadSha256, archive.evidence.workloadSha256);
  assert.equal(evidence.mapping.pid, archive.evidence.mapping.pid);
  assert.equal(evidence.diagnosis.vehicles.length, priority.workload.vehicles.length);
});

test('archive boundaries detect partial packets before decoding any embedded data', () => {
  const { bytes, id } = createArchive(standard);
  assert.throws(() => openArchive(bytes.subarray(0, bytes.length - 1), id), { code: 'ARCHIVE_HASH' });
  assert.throws(() => openArchive(bytes.subarray(0, bytes.length - 1)), /section lengths/);
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => openArchive(damaged), /section does not match/);
  const flags = Buffer.from(bytes);
  flags.writeUInt32LE(1, 20);
  assert.throws(() => openArchive(flags), /section lengths/);
  const trailing = Buffer.concat([bytes, Buffer.from('x')]);
  assert.throws(() => openArchive(trailing), /section lengths/);
});
