import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateError, readLimited, requireThat } from '../contracts.js';
import { inspectElf } from '../evidence/elf.js';
import { decodeTrace, MAX_TRACE_BYTES } from '../evidence/wire.js';
import { nativeSource } from './sample-source.js';
import { nativeInput, validateWorkload } from './workload.js';

const TARGETS = new Map([['standard', 1], ['priority', 2]]);
const TOOL = '/usr/bin/gcc';
const GCC_VERSION = '12.2.0';
const FIXED_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' });
export const MAX_ELF_BYTES = 512 * 1024;

export function revisionNumber(revision) {
  requireThat(TARGETS.has(revision), 'REVISION', 'Unknown controller revision',
    { revision, choices: [...TARGETS.keys()] });
  return TARGETS.get(revision);
}

function run(command, args, { input = '', maxBuffer = 32 * 1024, timeout = 10_000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd,
      env: FIXED_ENV,
      encoding: 'buffer',
      maxBuffer,
      timeout,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new GateError('PROCESS', 'Tool or self-owned controller process failed', {
          executable: command,
          status: error.code ?? null,
          signal: error.signal ?? null,
          killed: Boolean(error.killed),
          diagnostics: stderr.toString('utf8').trim().slice(0, 3000),
        }));
      } else {
        resolve(stdout);
      }
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
        child.kill();
        reject(error);
      }
    });
    child.stdin.end(input);
  });
}

async function buildSample(revision, dir) {
  const target = revisionNumber(revision);
  requireThat(process.platform === 'linux' && process.arch === 'x64', 'ENVIRONMENT',
    'Native acquisition uses GNU/Linux x86-64');
  const version = (await run(TOOL, ['-dumpfullversion'])).toString('utf8').trim();
  requireThat(version === GCC_VERSION, 'ENVIRONMENT', 'GCC release does not match the sample builder',
    { expected: GCC_VERSION, actual: version });
  const binary = join(dir, 'gate-sample');
  await run(TOOL, [
    '-x', 'c', '-', '-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror',
    '-fPIE', '-pie', '-fno-ipa-icf', '-Wl,--build-id=sha1',
    `-DREVISION=${target}`, '-o', binary,
  ], { input: nativeSource, cwd: dir, timeout: 25_000 });
  const image = await readLimited(binary, MAX_ELF_BYTES);
  const elf = inspectElf(image);
  requireThat(elf.revision === target, 'ELF', 'Compiled controller revision differs from the build request');
  return { path: binary, image, elf };
}

async function withBuild(revision, operation) {
  const dir = await mkdtemp(join(tmpdir(), 'gate-sample-'));
  try {
    return await operation(await buildSample(revision, dir), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function buildIdentity(revision) {
  return withBuild(revision, async ({ elf }) => ({
    revision,
    buildId: elf.buildId,
    sha256: elf.sha256,
    probes: elf.probes,
  }));
}

export async function acquire(revision, input) {
  const workload = validateWorkload(input);
  return withBuild(revision, async (binary, dir) => {
    const observed = await run(binary.path, [], {
      input: nativeInput(workload),
      maxBuffer: MAX_TRACE_BYTES,
      timeout: 5_000,
      cwd: dir,
    });
    const captured = decodeTrace(observed, binary.elf);
    requireThat(captured.exit.status === 0, 'CHILD_EXIT', 'Controller did not complete observation',
      { status: captured.exit.status, observations: captured.events.length });
    return {
      revision,
      image: binary.image,
      observed,
      workload,
    };
  });
}
