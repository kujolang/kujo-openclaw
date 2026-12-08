import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { mcpProfileLayoutAllowed } from '../src/host/mcp-profile.mjs';
import { lock, plugin, sha, verifyRuntime } from '../src/host/platform.mjs';
import { runWorker } from '../src/host/worker.mjs';
import { verifyFactoryCases } from '../src/host/factory-runs.mjs';

async function sample(values, invoke, check) {
  const times = [];
  for (const value of values) {
    const start = performance.now();
    const result = await invoke(value);
    times.push(performance.now() - start);
    check(result, value);
  }
  times.sort((a, b) => a - b);
  return { samples: times.length, min: times[0],
    median: (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2,
    max: times.at(-1) };
}

const runtime = await verifyRuntime();
assert.ok(runtime, 'Install the pinned Kujo runtime before benchmarking.');
const catalog = JSON.parse(await readFile(join(plugin, 'manifests/capabilities.json'), 'utf8'));
const summary = ({ id, title, kind, integration, tool }) => ({ id, title, kind, integration, tool: tool ?? null });
const selections = Array.from({ length: 20 }, (_, index) => catalog[Math.floor(index * catalog.length / 20)]);
const offsets = Array.from({ length: 20 }, (_, index) => index * 3);
const request = (tool, input) => runWorker(runtime.path, 'metadata.kujo', { tool, input, plugin });
const inspect = await sample(selections, row => request('kujo_inspect', { id: row.id }),
  (result, row) => assert.deepEqual(result, { ok: true, capability: row }));
const browse = await sample(offsets, offset => request('kujo_discover', { offset, limit: 5 }),
  (result, offset) => assert.deepEqual(result, { ok: true, items: catalog.slice(offset, offset + 5).map(summary),
    total: catalog.length, next_offset: offset + 5 }));
const filter = await sample(offsets, offset => request('kujo_discover', { offset, limit: 5, query: 'kujo' }),
  (result, offset) => {
    const matches = catalog.filter(row => [row.id, row.title, row.owner].join(' ').toLowerCase().includes('kujo'));
    assert.deepEqual(result, { ok: true, items: matches.slice(offset, offset + 5).map(summary),
      total: matches.length, next_offset: offset + 5 < matches.length ? offset + 5 : null });
  });

const scratch = await mkdtemp(join(await realpath(tmpdir()), 'kujo-cold-bench-'));
try {
  const root = join(scratch, 'mcp');
  await mkdir(root);
  for (let index = 0; index < 12; index++) {
    const parent = join(root, 'pkg-' + index);
    await mkdir(parent);
    await Promise.all(Array.from({ length: 48 }, async (_, child) => {
      const path = join(parent, 'part-' + child);
      await mkdir(path);
      for (let file = 0; file < 6; file++) await writeFile(join(path, file + '.txt'), '');
    }));
  }
  const evidence = join(scratch, 'evidence', 'cli-runtime-012345');
  await mkdir(evidence, { recursive: true });
  const cases = [];
  const bytes = Buffer.alloc(32768, 0x61);
  for (let index = 0; index < 4; index++) {
    const name = 'case-' + index;
    await mkdir(join(evidence, name));
    const records = {};
    for (const key of ['preflight.json', 'definition.json', 'execution-profile.json', 'effective.json', 'cleanup.json']) {
      records[key] = sha(bytes);
      await writeFile(join(evidence, name, key), bytes);
    }
    cases.push({ index, ok: true, evidence: name, workcellRecords: records });
  }
  const profiles = await sample(offsets, () => mcpProfileLayoutAllowed(root, new AbortController().signal), value => assert.equal(value, true));
  const factoryProof = await sample(offsets, () => verifyFactoryCases(scratch, cases), value => assert.equal(value, undefined));
  console.log(JSON.stringify({ environment: { node: process.version, kujo: lock.runtime_version, platform: process.platform,
    arch: process.arch, cpu: cpus()[0]?.model }, inspect, browse, filter, profiles, factoryProof, rssBytes: process.memoryUsage().rss }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
