import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { mcpProfileLayoutAllowed } from '../src/host/mcp-profile.mjs';
import { createCatalogReader } from '../src/host/catalog-cache.mjs';
import { verifySourceTree } from '../src/host/source-integrity.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kujo-perf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('warm source verification detects changed bytes, replaced paths and membership drift', async t => {
  const root = await scratch(t);
  const file = join(root, 'module.kujo');
  const data = 'print(1)\n';
  const sha = input => createHash('sha256').update(input).digest('hex');
  const pin = { tree_files: 1, tree_bytes: data.length, tree_sha256: sha('module.kujo\0' + sha(data) + '\n') };
  const verify = () => verifySourceTree(root, pin, { reuse: true });
  await writeFile(file, data);
  const mtime = new Date(1700000000000);
  await utimes(file, mtime, mtime);
  const later = Date.now() + 4000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(await verify(), true);
  assert.equal(await verify(), true);

  await setTimeout(12);
  await writeFile(file, 'print(2)\n');
  await utimes(file, mtime, mtime);
  assert.equal(await verify(), false);
  await writeFile(file, data);
  assert.equal(await verify(), true);

  const moved = join(root, 'elsewhere');
  await rename(file, moved);
  assert.equal(await verify(), false);
  await symlink(moved, file);
  assert.equal(await verify(), false);
  await unlink(file);
  await rename(moved, file);
  assert.equal(await verify(), true);
  await writeFile(moved, data);
  assert.equal(await verify(), false);
  await unlink(moved);
  assert.equal(await verify(), true);
});

async function catalogFixture(t) {
  const root = await scratch(t);
  await mkdir(join(root, 'src', 'kujo'), { recursive: true });
  await mkdir(join(root, 'manifests'));
  const index = join(root, 'manifests', 'catalog-index.json');
  const manifest = join(root, 'manifests', 'capabilities.json');
  const script = join(root, 'src', 'kujo', 'metadata.kujo');
  await Promise.all([index, manifest, script, join(root, 'src', 'kujo', 'catalog.kujo')].map(file => writeFile(file, 'fixture')));
  return { root, index, manifest, script };
}

test('catalog reuse observes source changes and returns independent structured results', async t => {
  const { root, index, manifest, script } = await catalogFixture(t);
  const catalog = createCatalogReader(root);
  const runtime = { path: 'fixture', identity: 'pinned' };
  const options = { signal: new AbortController().signal };
  let calls = 0;
  const worker = async () => ({ ok: true, items: [{ sequence: ++calls }] });
  const read = (tool, input) => catalog.read(runtime, { tool, input }, options, worker);
  const discover = input => read('kujo_discover', input);
  const inspect = () => read('kujo_inspect', { id: 'software-factory' });
  const first = await discover({ kind: 'ability', limit: 2 });
  first.items[0].sequence = 1000;
  assert.equal((await discover({ limit: 2, kind: 'ability' })).items[0].sequence, 1);
  assert.equal((await inspect()).items[0].sequence, 2);
  await writeFile(index, 'changed-index');
  assert.equal((await discover({ kind: 'ability', limit: 2 })).items[0].sequence, 3);
  assert.equal((await inspect()).items[0].sequence, 2);
  await writeFile(manifest, 'changed-details');
  assert.equal((await inspect()).items[0].sequence, 4);
  await writeFile(script, 'changed-script');
  assert.equal((await inspect()).items[0].sequence, 5);

  await rename(join(root, 'manifests'), join(root, 'moved'));
  await symlink(join(root, 'moved'), join(root, 'manifests'));
  await inspect();
  await inspect();
  assert.equal(calls, 7);
});

test('catalog reuse bounds memory and discards failures, aborted calls and unstable results', async t => {
  const { root, index } = await catalogFixture(t);
  const catalog = createCatalogReader(root);
  const runtime = { path: 'fixture', identity: 'pinned' };
  const signal = new AbortController().signal;
  const read = (offset, worker, options = { signal }) =>
    catalog.read(runtime, { tool: 'kujo_discover', input: { offset } }, options, worker);
  let calls = 0;
  const success = async () => ({ ok: true, sequence: ++calls });
  const unstable = async () => {
    await writeFile(index, 'new-while-running');
    return success();
  };
  assert.equal((await read(0, unstable)).sequence, 1);
  assert.equal((await read(0, success)).sequence, 2);
  assert.equal((await read(0, success)).sequence, 2);
  const error = { ok: false, code: 'worker_failed' };
  assert.deepEqual(await read(1, async () => error), error);
  assert.equal((await read(1, success)).sequence, 3);
  assert.deepEqual(await read(1, success, { signal: AbortSignal.abort() }), { ok: false, code: 'cancelled' });
  for (let offset = 2; offset < 66; offset++) await read(offset, success);
  assert.equal((await read(0, success)).sequence, 68);

  catalog.clear();
  const large = async () => ({ ok: true, sequence: ++calls, data: 'a'.repeat(60000) });
  for (let offset = 0; offset < 5; offset++) await read(offset, large);
  assert.equal((await read(0, large)).sequence, 74);
});

test('MCP preflight shares the exact global entry limit across independent directories', async t => {
  const root = await scratch(t);
  for (const [name, count] of [['lib', 4], ['examples', 4], ['node_modules', 5]]) {
    const path = join(root, name);
    await mkdir(path);
    for (let index = 0; index < count; index++) await writeFile(join(path, String(index)), '');
  }
  const controller = new AbortController();
  assert.equal(await mcpProfileLayoutAllowed(root, controller.signal, 16), true);
  const cancelled = mcpProfileLayoutAllowed(root, controller.signal, 16);
  controller.abort();
  assert.equal(await cancelled, false);
  await writeFile(join(root, 'examples', 'over-limit'), '');
  assert.equal(await mcpProfileLayoutAllowed(root, new AbortController().signal, 16), false);
});
