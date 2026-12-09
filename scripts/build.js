import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { buildIdentity } from '../src/device/capture.js';

const files = await readdir('src', { recursive: true });
for (const file of files.filter(path => path.endsWith('.js'))) {
  const node = spawnSync(process.execPath, ['--check', 'src/' + file], { stdio: 'inherit' });
  if (node.status !== 0) throw node.error ?? new Error('Syntax check failed: ' + file);
}
const builds = await Promise.all(['standard', 'priority'].map(buildIdentity));
if (builds[0].buildId === builds[1].buildId) throw new Error('Builds must be distinguishable');
console.log(JSON.stringify({ node: process.version, builds }, null, 2));
