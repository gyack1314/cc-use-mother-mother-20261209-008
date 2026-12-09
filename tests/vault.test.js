import assert from 'node:assert/strict';
import { afterEach, before, test } from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { acquire } from '../src/device/capture.js';
import { loadWorkload } from '../src/device/workload.js';
import { EvidenceVault } from '../src/evidence/vault.js';
import { createArchive } from '../src/evidence/archive.js';

const command = promisify(execFile);
const roots = [];
let authentic, second;
before(async () => {
  const workload = await loadWorkload('fixtures/quiet.json');
  [authentic, second] = await Promise.all([
    acquire('standard', workload),
    acquire('priority', workload),
  ]);
});

async function root() {
  const folder = await mkdtemp(join(tmpdir(), 'gate-test-'));
  roots.push(folder);
  return folder;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function cli(vault, ...args) {
  const { stdout } = await command(process.execPath, ['src/cli.js', ...args, '--vault', vault]);
  return JSON.parse(stdout);
}

test('same observation survives concurrent retries as one committed archive', async () => {
  const folder = await root();
  const vault = new EvidenceVault(join(folder, 'evidence'));
  const empty = await vault.list();
  assert.deepEqual(empty, { items: [], next: null, staging: 0, errors: [] });
  const writes = await Promise.all(Array.from({ length: 8 }, () => vault.commit(authentic)));
  assert.equal(new Set(writes.map(write => write.id)).size, 1);
  assert.equal(writes.filter(write => write.created).length, 1);
  const { id } = writes[0];
  const read = await vault.verify(id);
  assert.equal(read.revision, 'standard');
  assert.equal(read.id, id);
  assert.equal(read.diagnosis.vehicles.length, 3);
  assert.deepEqual(await readdir(vault.root), [id + '.gate']);
});

test('a permanent poisoned archive is kept visible while other receipts remain usable', async () => {
  const folder = await root();
  const vault = new EvidenceVault(folder);
  const good = await vault.commit(authentic);
  const bad = await vault.commit(second);
  const original = await readFile(vault.pathOf(bad.id));
  const truncated = original.subarray(0, original.length - 12);
  await writeFile(vault.pathOf(bad.id), truncated);
  await assert.rejects(vault.verify(bad.id), { code: 'ARCHIVE_HASH' });
  await assert.rejects(vault.commit(second), { code: 'ARCHIVE_HASH' });
  assert.deepEqual(await readFile(vault.pathOf(bad.id)), truncated);
  const page = await vault.list();
  assert.deepEqual(page.items.map(item => item.id), [good.id]);
  assert.deepEqual(page.errors.map(item => item.id), [bad.id]);
  assert.equal((await vault.verify(good.id)).buildId, good.evidence.buildId);
});

test('staging objects from interrupted writes do not masquerade as archived evidence', async () => {
  const folder = await root();
  const vault = new EvidenceVault(folder);
  await writeFile(join(folder, '.capture-00000000-0000-0000-0000-000000000000.tmp'), 'partial');
  await writeFile(join(folder, 'handover.log'), 'outside archive');
  const expected = createArchive(authentic).id;
  await assert.rejects(vault.verify(expected), { code: 'NOT_FOUND' });
  assert.equal((await vault.list()).staging, 1);
  assert.equal((await vault.commit(authentic)).id, expected);
  const contents = await vault.list();
  assert.equal(contents.items.length, 1);
  assert.equal(contents.staging, 1);
  assert.deepEqual(contents.errors, []);
});

test('sorted listing cursors cover different builds and allow independent revision filters', async () => {
  const vault = new EvidenceVault(await root());
  const receipts = await Promise.all([vault.commit(authentic), vault.commit(second)]);
  const [first, last] = receipts.map(receipt => receipt.id).sort();
  const page = await vault.list({ limit: 1 });
  assert.equal(page.next, first);
  assert.deepEqual(page.items.map(item => item.id), [first]);
  const terminal = await vault.list({ after: page.next, limit: 1 });
  assert.equal(terminal.next, null);
  assert.deepEqual(terminal.items.map(item => item.id), [last]);
  const priority = await vault.list({ revision: 'priority' });
  assert.equal(priority.items.length, 1);
  assert.equal(priority.items[0].id, receipts[1].id);
  await assert.rejects(vault.list({ limit: 0 }), { code: 'VAULT' });
  await assert.rejects(vault.list({ after: '../directory' }), { code: 'IDENTITY' });
});

test('vault rejects symlinks and malformed identifiers for certificate lookup', async () => {
  const vault = new EvidenceVault(await root());
  const receipt = await vault.commit(authentic);
  const alias = 'a'.repeat(64);
  await symlink(vault.pathOf(receipt.id), vault.pathOf(alias));
  await assert.rejects(vault.verify(alias), { code: 'VAULT' });
  await assert.rejects(vault.verify('../quiet.json'), { code: 'IDENTITY' });
  const view = await vault.list();
  assert.equal(view.items.length, 1);
  assert.equal(view.errors[0].id, alias);
  assert.equal(view.errors[0].code, 'VAULT');
});

test('portable packet maintains the same seal and refuses overwriting a conflicting handoff', async () => {
  const folder = await root();
  const first = new EvidenceVault(join(folder, 'first'));
  const next = new EvidenceVault(join(folder, 'next'));
  const { id, evidence } = await first.commit(authentic);
  const packet = join(folder, 'handoff.gate');
  assert.deepEqual(await first.copy(id, packet), { id, path: packet, created: true });
  assert.equal((await first.copy(id, packet)).created, false);
  await assert.rejects(next.receive(packet, '0'.repeat(64)), { code: 'ARCHIVE_HASH' });
  assert.equal((await next.list()).items.length, 0);
  assert.equal((await next.receive(packet, id)).created, true);
  assert.equal((await next.receive(packet, id)).created, false);
  assert.deepEqual(await next.verify(id), evidence);
  const other = await first.commit(second);
  await assert.rejects(first.copy(other.id, packet), { code: 'ARCHIVE_HASH' });
  assert.deepEqual(await readFile(packet), await readFile(first.pathOf(id)));
});

test('public CLI captures, hands off, compares and scopes runtime evidence', async () => {
  const folder = await root();
  const next = join(folder, 'next');
  const packet = join(folder, 'handoff.gate');
  const [control, candidate] = await Promise.all(['standard', 'priority'].map(revision => {
    return cli(folder, 'capture', '--revision', revision, '--workload', 'fixtures/rush.json');
  }));
  assert.notEqual(control.id, candidate.id);
  assert.notEqual(control.buildId, candidate.buildId);
  assert.equal(control.created, true);
  const result = await cli(folder, 'compare', control.id, candidate.id);
  assert.equal(result.verdict, 'mixed');
  assert.equal(result.vehicles.find(v => v.id === 12).after.grant.tick, 8);
  const window = await cli(folder, 'timeline', candidate.id, '--from', '8', '--through', '8', '--lane', '0');
  assert.equal(window.events.length, 2);
  assert.equal(window.events[1].vehicle, 12);
  assert.equal((await cli(folder, 'export', candidate.id, '--file', packet)).created, true);
  assert.equal((await cli(next, 'import', candidate.id, '--file', packet)).created, true);
  const restored = await cli(next, 'verify', candidate.id);
  assert.equal(restored.diagnosis.vehicles.find(v => v.id === 12).grant.pc, window.events[1].pc);
  const inventory = await cli(next, 'list');
  assert.equal(inventory.items[0].buildId, candidate.buildId);
});

test('public CLI produces actionable exit status and never emits a success JSON on error', async () => {
  const folder = await root();
  await assert.rejects(cli(folder, 'list', '--limit', '1', '--limit', '2'), error => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.equal(JSON.parse(error.stderr).code, 'USAGE');
    return true;
  });
  await assert.rejects(cli(folder, 'verify', '0'.repeat(64)), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(JSON.parse(error.stderr).code, 'NOT_FOUND');
    return true;
  });
  assert.equal((await cli(folder, 'list')).items.length, 0);
});
