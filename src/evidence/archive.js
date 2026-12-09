import { canonical, digest, fields, integer, parseJson, requireThat, sha256 } from '../contracts.js';
import { validateWorkload, workloadDigest, MAX_WORKLOAD_BYTES } from '../device/workload.js';
import { MAX_ELF_BYTES, revisionNumber } from '../device/capture.js';
import { reconstruct } from '../diagnosis/reconstruct.js';
import { inspectElf } from './elf.js';
import { decodeTrace, MAX_TRACE_BYTES } from './wire.js';

const MAGIC = Buffer.from('GATEARC1');
const PREFIX = 24;
const MAX_MANIFEST = MAX_WORKLOAD_BYTES + 4096;
export const MAX_ARCHIVE = PREFIX + MAX_MANIFEST + MAX_ELF_BYTES + MAX_TRACE_BYTES;

function manifestDescription(record, elf, trace) {
  requireThat(elf.revision === revisionNumber(record.revision),
    'ARCHIVE', 'Declared controller revision does not match the ELF marker');
  return {
    schema: 1,
    revision: record.revision,
    buildId: elf.buildId,
    elfSha256: elf.sha256,
    observedSha256: sha256(record.observed),
    observations: trace.events.length,
    workloadSha256: workloadDigest(record.workload),
    workload: record.workload,
  };
}

function validateManifest(raw) {
  fields(raw, [
    'schema', 'revision', 'buildId', 'elfSha256', 'observedSha256', 'observations',
    'workloadSha256', 'workload',
  ], 'evidence manifest', 'ARCHIVE');
  integer(raw.schema, 1, 1, 'evidence schema', 'ARCHIVE');
  revisionNumber(raw.revision);
  digest(raw.buildId, 'buildId', 40);
  digest(raw.elfSha256, 'elfSha256');
  digest(raw.observedSha256, 'observedSha256');
  digest(raw.workloadSha256, 'workloadSha256');
  integer(raw.observations, 1, 513, 'observations', 'ARCHIVE');
  return { ...raw, workload: validateWorkload(raw.workload) };
}

function decodePrefix(bytes) {
  requireThat(
    Buffer.isBuffer(bytes) && bytes.length >= PREFIX && bytes.length <= MAX_ARCHIVE
      && bytes.subarray(0, 8).equals(MAGIC),
    'ARCHIVE',
    'Unrecognized evidence file',
  );
  const metadataLength = bytes.readUInt32LE(8);
  const imageLength = bytes.readUInt32LE(12);
  const traceLength = bytes.readUInt32LE(16);
  const imageStart = PREFIX + metadataLength;
  const traceStart = imageStart + imageLength;
  requireThat(
    bytes.readUInt32LE(20) === 0 && metadataLength > 0 && metadataLength <= MAX_MANIFEST
      && imageLength > 0 && imageLength <= MAX_ELF_BYTES && traceLength > 0 && traceLength <= MAX_TRACE_BYTES
      && bytes.length === traceStart + traceLength,
    'ARCHIVE',
    'Evidence section lengths do not match the archive',
  );
  return {
    manifestBytes: bytes.subarray(PREFIX, imageStart),
    image: bytes.subarray(imageStart, traceStart),
    observed: bytes.subarray(traceStart),
  };
}

export function createArchive(record) {
  revisionNumber(record.revision);
  const workload = validateWorkload(record.workload);
  const elf = inspectElf(record.image);
  const trace = decodeTrace(record.observed, elf);
  const manifest = manifestDescription({ ...record, workload }, elf, trace);
  const text = Buffer.from(canonical(manifest));
  requireThat(text.length <= MAX_MANIFEST, 'ARCHIVE', 'Manifest exceeds evidence size limit');
  const prefix = Buffer.alloc(PREFIX);
  MAGIC.copy(prefix);
  prefix.writeUInt32LE(text.length, 8);
  prefix.writeUInt32LE(record.image.length, 12);
  prefix.writeUInt32LE(record.observed.length, 16);
  const bytes = Buffer.concat([prefix, text, record.image, record.observed]);
  const id = sha256(bytes);
  return { id, bytes, evidence: explain(id, manifest, trace, workload) };
}

function explain(id, manifest, trace, workload) {
  return {
    id,
    revision: manifest.revision,
    buildId: manifest.buildId,
    elfSha256: manifest.elfSha256,
    observedSha256: manifest.observedSha256,
    workloadSha256: manifest.workloadSha256,
    observations: manifest.observations,
    mapping: { pid: trace.pid, loadBias: trace.bias },
    childExit: trace.exit.status,
    diagnosis: reconstruct(workload, trace),
  };
}

export function openArchive(bytes, expectedId = undefined) {
  const id = sha256(bytes);
  if (expectedId !== undefined) {
    digest(expectedId, 'archive identifier');
    requireThat(expectedId === id, 'ARCHIVE_HASH', 'Archive bytes do not match their sealed identity',
      { expectedId, actual: id });
  }
  const parts = decodePrefix(bytes);
  const declared = validateManifest(parseJson(parts.manifestBytes, 'evidence manifest'));
  requireThat(Buffer.from(canonical(declared)).equals(parts.manifestBytes),
    'ARCHIVE', 'Manifest is not in canonical form');
  requireThat(sha256(parts.image) === declared.elfSha256
    && sha256(parts.observed) === declared.observedSha256
    && workloadDigest(declared.workload) === declared.workloadSha256,
  'ARCHIVE_HASH', 'An archive section does not match the manifest');
  const elf = inspectElf(parts.image);
  const trace = decodeTrace(parts.observed, elf);
  const computed = manifestDescription({ ...parts, workload: declared.workload, revision: declared.revision }, elf, trace);
  requireThat(canonical(computed) === canonical(declared),
    'ARCHIVE', 'Evidence manifest disagrees with the native observation');
  return explain(id, computed, trace, declared.workload);
}
