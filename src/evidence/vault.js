import { mkdir, readdir } from 'node:fs/promises';
import { basename, dirname, resolve, join } from 'node:path';
import { digest, GateError, requireThat, sha256 } from '../contracts.js';
import { createArchive, MAX_ARCHIVE, openArchive } from './archive.js';
import { readRegularAt, writeOnce } from './write-once.js';

const ENTRY = /^([a-f0-9]{64})\.gate$/;
const STAGING = /^\.capture-[a-f0-9-]{36}\.tmp$/;
const PAGE_SIZE = 100;

async function matchExisting(path, id) {
  const original = await readRegularAt(path, MAX_ARCHIVE);
  requireThat(sha256(original) === id, 'ARCHIVE_HASH',
    'Existing evidence has the same name with different bytes', { id });
}

export class EvidenceVault {
  constructor(location) {
    requireThat(typeof location === 'string' && location.length > 0, 'VAULT', 'Vault directory is required');
    this.root = resolve(location);
  }

  pathOf(id) {
    return join(this.root, digest(id, 'evidence identifier') + '.gate');
  }

  async install({ id, bytes, evidence }) {
    const name = basename(this.pathOf(id));
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const created = await writeOnce(this.root, name, bytes, path => matchExisting(path, id));
    return { id, created, evidence };
  }

  async commit(record) {
    return this.install(createArchive(record));
  }

  async read(id) {
    const entry = this.pathOf(id);
    try {
      const bytes = await readRegularAt(entry, MAX_ARCHIVE);
      return { id, evidence: openArchive(bytes, id), bytes };
    } catch (error) {
      if (error.code === 'ENOENT') throw new GateError('NOT_FOUND', 'Evidence does not exist', { id });
      if (error.code === 'ELOOP') throw new GateError('VAULT', 'Evidence must be a regular file', { id });
      throw error;
    }
  }

  async verify(id) {
    return (await this.read(id)).evidence;
  }

  async receive(path, expected) {
    digest(expected, 'original evidence identifier');
    const bytes = await readRegularAt(path, MAX_ARCHIVE);
    const evidence = openArchive(bytes, expected);
    return this.install({ id: expected, bytes, evidence });
  }

  async copy(id, destination) {
    const { bytes } = await this.read(id);
    const target = resolve(destination);
    const created = await writeOnce(dirname(target), basename(target), bytes, path => matchExisting(path, id));
    return { id, path: target, created };
  }

  async list({ after = undefined, limit = PAGE_SIZE, revision = undefined } = {}) {
    requireThat(Number.isSafeInteger(limit) && limit > 0 && limit <= PAGE_SIZE,
      'VAULT', 'Evidence page size must be between 1 and 100');
    if (after !== undefined) digest(after, 'page cursor');
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { items: [], next: null, staging: 0, errors: [] };
      throw error;
    }
    const ids = [];
    let staging = 0;
    for (const entry of entries) {
      if (STAGING.test(entry.name)) staging++;
      const match = ENTRY.exec(entry.name);
      if (match && (!after || match[1] > after)) ids.push(match[1]);
    }
    ids.sort();
    const items = [];
    const errors = [];
    let cursor = null;
    for (const id of ids) {
      if (items.length + errors.length === limit) {
        return { items, next: cursor, staging, errors };
      }
      cursor = id;
      try {
        const entry = await this.verify(id);
        if (revision === undefined || entry.revision === revision) {
          items.push({
            id,
            revision: entry.revision,
            buildId: entry.buildId,
            observations: entry.observations,
            workloadSha256: entry.workloadSha256,
          });
        }
      } catch (error) {
        errors.push({ id, code: error.code ?? 'IO', message: error.message });
      }
    }
    return { items, next: null, staging, errors };
  }
}
