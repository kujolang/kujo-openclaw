import assert from 'node:assert/strict';
import { cpus, platform, release, totalmem } from 'node:os';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

function millis(start) { return Math.round((performance.now() - start) * 100) / 100; }
const start = performance.now();
const { default: plugin } = await import('../index.mjs');
const importMs = millis(start);
const tools = new Map();
const registrationStart = performance.now();
plugin.register({
  pluginConfig: {},
  registerTool(factory, opts) { tools.set(opts.name, factory); },
  on() {},
});
const registrationMs = millis(registrationStart);
const metadata = tools.get('kujo_discover').create({});
const inspect = tools.get('kujo_inspect').create({});
const cold = performance.now();
const first = await metadata.execute('cold', { kind: 'ability', limit: 10 });
const coldDiscoveryMs = millis(cold);
assert.equal(first.details.ok, true, JSON.stringify(first.details));
async function sample(values, run) {
  const timings = [];
  for (const value of values) {
    const start = performance.now();
    await run(value);
    timings.push(millis(start));
  }
  timings.sort((a, b) => a - b);
  const lower = timings[Math.floor((timings.length - 1) / 2)];
  const upper = timings[Math.floor(timings.length / 2)];
  return { samples: timings.length, min: timings[0], median: (lower + upper) / 2, max: timings.at(-1) };
}
const measureTool = (tool, valid = result => result.ok === true) => async input => {
  const { details } = await tool.execute('benchmark', input);
  assert.ok(valid(details), JSON.stringify(details));
};
const same = value => Array(12).fill(value);
const warmDiscoveryMs = await sample(same({ kind: 'ability', limit: 10 }),
  measureTool(metadata, result => JSON.stringify(result) === JSON.stringify(first.details)));
const distinctDiscoveryMs = await sample(Array.from({ length: 12 }, (_, offset) => ({ kind: 'ability', offset, limit: 3 })),
  measureTool(metadata, result => result.ok && result.items.length === 3));
const inspectInput = { id: 'software-factory' };
await measureTool(inspect)(inspectInput);
const repeatedInspectMs = await sample(same(inspectInput), measureTool(inspect, result => result.capability?.id === inspectInput.id));
const { lock, sourceState, validators } = await import('../src/host/platform.mjs');
const sourceIntegrityMs = {};
if (process.argv.includes('--sources')) {
  for (const name of ['dispatch', 'lens', 'casefile']) {
    const verify = async () => assert.equal(await sourceState(name, validators[name], true), 'present');
    const start = performance.now();
    await verify();
    sourceIntegrityMs[name] = { cold: millis(start), warm: await sample(same(null), verify) };
  }
}
const workspace = process.env.KUJO_OPENCLAW_BENCH_WORKSPACE;
const scopedToolsMs = {};
if (workspace) {
  const { createBackend } = await import('../src/host/backend.mjs');
  const backend = createBackend();
  const context = { agentId: 'benchmark', sessionId: 'fixture', workspaceDir: workspace, sandboxed: false,
    assertInvocationCurrent() {} };
  const call = (tool, input) => backend.call(tool, input, context, undefined, true, 'benchmark');
  try {
    const dispatch = { document: JSON.stringify({ id: 'bench', name: 'Benchmark', input_schema: { type: 'dict' },
      tools: ['documentation_query'], steps: [{ id: 'docs', name: 'Retrieve documentation', type: 'tool',
        tool_name: 'documentation_query', input_from: ['input'], output_key: 'documentation' }] }) };
    const handoff = { role: 'chain.code-reviewer', task: 'Review the scoped artifact', scope: 'Read-only', checks: 'Inspect the receipt.' };
    for (const [tool, input, valid, count] of [
      ['kujo_doctor', {}, result => result.runtime?.workspace_bound, 6],
      ['kujo_dispatch_validate', dispatch, result => result.valid === true, 6],
      ['kujo_handoff_prepare', handoff, result => result.ok === true && result.delegated === false, 6],
      ['kujo_patchbrief', {}, result => result.ok === true && !!result.evidence, 4],
    ]) {
      const invoke = async () => {
        const result = await call(tool, input);
        assert.ok(valid(result), JSON.stringify(result));
      };
      const start = performance.now();
      await invoke();
      scopedToolsMs[tool] = { first: millis(start), subsequent: await sample(Array(count).fill(null), invoke) };
    }
  } finally {
    backend.stop();
  }
}
const parallel = performance.now();
const results = await Promise.all(Array.from({ length: 3 }, () => metadata.execute('parallel', { limit: 5 })));
const concurrencyMs = millis(parallel);
const trusted = { agentId: 'benchmark', sandboxed: false, assertInvocationCurrent() {} };
const schemaTools = new Map();
plugin.register({ pluginConfig: { reviewAgents: [trusted.agentId], workflowAgents: [trusted.agentId], watchdogPort: 7700 }, on() {},
  registerTool(factory, opts) { schemaTools.set(opts.name, factory.create(trusted)); } });
const schemas = [...schemaTools.values()].filter(Boolean).map(({ name, description, parameters }) => ({ name, description, parameters }));
console.log(JSON.stringify({
  environment: { node: process.version, platform: platform(), kernel: release(), arch: process.arch,
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryBytes: totalmem(),
    kujo: lock.runtime_version },
  importMs, registrationMs, coldDiscoveryMs, warmDiscoveryMs, distinctDiscoveryMs, repeatedInspectMs, sourceIntegrityMs, scopedToolsMs,
  concurrency: { submitted: results.length, completed: results.filter(x => x.details.ok).length,
    busy: results.filter(x => x.details.code === 'busy').length, elapsedMs: concurrencyMs },
  context: { schemaBytes: Buffer.byteLength(JSON.stringify(schemas)),
    skillBytes: (await readFile(new URL('../skills/kujo-engineering/SKILL.md', import.meta.url))).length,
    exampleDiscoveryBytes: Buffer.byteLength(JSON.stringify(first.details)) },
  adapterRssBytes: process.memoryUsage().rss,
}, null, 2));
