import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GateError, integer, requireThat } from './contracts.js';
import { acquire, buildIdentity, revisionNumber } from './device/capture.js';
import { loadWorkload } from './device/workload.js';
import { compareObservations } from './diagnosis/compare.js';
import { traceWindow } from './diagnosis/timeline.js';
import { EvidenceVault } from './evidence/vault.js';

const HELP = `道口控制器取证

  node src/cli.js build --revision standard
  node src/cli.js capture --revision standard --workload fixtures/rush.json
  node src/cli.js verify <证据编号>
  node src/cli.js compare <对照编号> <候选编号> [--tolerance <跳数>]
  node src/cli.js list [--revision <版本>] [--after <游标>] [--limit <条数>]
  node src/cli.js timeline <证据编号> [--from <跳数>] [--through <跳数>] [--lane <道口>]
  node src/cli.js export <证据编号> --file <包路径>
  node src/cli.js import <原始证据编号> --file <包路径>

证据命令接受 --vault <目录>，默认 gate-evidence。
版本 standard 采用普通排队规则，priority 优先处理加急车辆。
`;

const string = { type: 'string' };
const COMMANDS = {
  build: { params: { revision: string }, positionals: 0 },
  capture: { params: { revision: string, workload: string, vault: string }, positionals: 0 },
  verify: { params: { vault: string }, positionals: 1 },
  compare: { params: { vault: string, tolerance: string }, positionals: 2 },
  list: { params: { vault: string, revision: string, after: string, limit: string }, positionals: 0 },
  timeline: { params: { vault: string, from: string, through: string, lane: string }, positionals: 1 },
  export: { params: { vault: string, file: string }, positionals: 1 },
  import: { params: { vault: string, file: string }, positionals: 1 },
};

function numeric(value, name, low, high, fallback) {
  if (value === undefined) return fallback;
  requireThat(/^(0|[1-9][0-9]*)$/.test(value), 'USAGE', `--${name} requires a decimal integer`);
  return integer(Number(value), low, high, name, 'USAGE');
}

function parse(command, args) {
  requireThat(Object.hasOwn(COMMANDS, command), 'USAGE', 'Unknown subcommand', { command });
  const spec = COMMANDS[command];
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: spec.params,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (error) {
    throw new GateError('USAGE', error.message);
  }
  const known = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    requireThat(!known.has(token.name), 'USAGE', 'Repeated command option', { option: token.name });
    known.add(token.name);
  }
  requireThat(parsed.positionals.length === spec.positionals, 'USAGE',
    'Unexpected number of positional arguments', { command, expected: spec.positionals });
  return parsed;
}

export async function execute(args) {
  const [command, ...options] = args;
  if (!command || (options.length === 0 && ['--help', 'help'].includes(command))) return HELP;
  const { values, positionals } = parse(command, options);
  if (command === 'build') return buildIdentity(values.revision);
  const vault = new EvidenceVault(values.vault ?? 'gate-evidence');
  if (command === 'capture') {
    revisionNumber(values.revision);
    requireThat(values.workload, 'USAGE', 'Provide a local workload file with --workload');
    const workload = await loadWorkload(values.workload);
    const record = await acquire(values.revision, workload);
    const receipt = await vault.commit(record);
    return {
      id: receipt.id,
      created: receipt.created,
      revision: record.revision,
      buildId: receipt.evidence.buildId,
      observations: receipt.evidence.observations,
    };
  }
  if (command === 'verify') return vault.verify(positionals[0]);
  if (command === 'timeline') {
    const evidence = await vault.verify(positionals[0]);
    return traceWindow(evidence, {
      from: numeric(values.from, 'from', 0, 100_000),
      through: numeric(values.through, 'through', 0, 100_000),
      lane: numeric(values.lane, 'lane', 0, 1),
    });
  }
  if (command === 'export' || command === 'import') {
    requireThat(values.file, 'USAGE', 'Provide a local evidence packet with --file');
    if (command === 'export') return vault.copy(positionals[0], values.file);
    const { id, created } = await vault.receive(values.file, positionals[0]);
    return { id, created };
  }
  if (command === 'list') {
    if (values.revision !== undefined) revisionNumber(values.revision);
    return vault.list({
      after: values.after,
      revision: values.revision,
      limit: numeric(values.limit, 'limit', 1, 100, 100),
    });
  }
  const tolerance = numeric(values.tolerance, 'tolerance', 0, 100_000, 0);
  const [before, after] = await Promise.all(positionals.map(id => vault.verify(id)));
  return compareObservations(before, after, tolerance);
}

export async function main(args, streams = process) {
  try {
    const response = await execute(args);
    if (typeof response === 'string') {
      streams.stdout.write(response);
    } else {
      streams.stdout.write(JSON.stringify(response, null, 2) + '\n');
    }
    return 0;
  } catch (error) {
    streams.stderr.write(JSON.stringify({
      code: error.code ?? 'INTERNAL',
      message: error.message,
      context: error.context ?? {},
    }) + '\n');
    return error.code === 'USAGE' ? 2 : 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
