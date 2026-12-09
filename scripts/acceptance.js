import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const vault = await mkdtemp(join(tmpdir(), 'gate-acceptance-'));

async function cli(...args) {
  const { stdout } = await run(process.execPath, ['src/cli.js', ...args, '--vault', vault]);
  return JSON.parse(stdout);
}

async function compare(workload) {
  const traces = await Promise.all(['standard', 'priority'].map(revision => {
    return cli('capture', '--revision', revision, '--workload', 'fixtures/' + workload + '.json');
  }));
  assert.notEqual(traces[0].buildId, traces[1].buildId);
  const evidence = await cli('verify', traces[1].id);
  assert.equal(evidence.childExit, 0);
  assert.match(evidence.diagnosis.cutoff.symbol, /gate_probe_cutoff/);
  return cli('compare', traces[0].id, traces[1].id);
}

try {
  const quiet = await compare('quiet');
  const rush = await compare('rush');
  const cutoff = await compare('cutoff');
  assert.equal(quiet.verdict, 'equivalent');
  assert.equal(rush.verdict, 'mixed');
  assert.equal(rush.vehicles.find(v => v.id === 11).change.ticks, 2);
  assert.equal(rush.vehicles.find(v => v.id === 12).change.ticks, -7);
  assert.equal(rush.lanes[1].verdict, 'equivalent');
  assert.equal(cutoff.verdict, 'inconclusive');
  assert.equal(cutoff.complete, false);
  assert.equal((await cli('list')).items.length, 6);
  console.log(JSON.stringify({
    quiet: { verdict: quiet.verdict, count: quiet.count },
    rush: {
      verdict: rush.verdict,
      count: rush.count,
      examples: rush.vehicles.filter(v => v.change.kind !== 'within-tolerance').map(vehicle => ({
        id: vehicle.id,
        waitDelta: vehicle.change.ticks,
        beforeGrant: vehicle.before.grant,
        afterGrant: vehicle.after.grant,
      })),
    },
    cutoff: { verdict: cutoff.verdict, complete: cutoff.complete, count: cutoff.count },
    builds: [rush.before.buildId, rush.after.buildId],
  }, null, 2));
} finally {
  await rm(vault, { recursive: true, force: true });
}
