import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBackend } from '../src/host/backend.mjs';
import { privateRecord, readBoundedBytes } from '../src/host/bounded-file.mjs';
import { verifyFactoryCases } from '../src/host/factory-runs.mjs';
import { sha } from '../src/host/platform.mjs';
import { readPlan } from '../src/host/workflows.mjs';

test('private state reads refuse shared link identities and artifact reads retain exact bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kujo-private-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'plan');
  const encoded = Buffer.from('\uFEFF{"ok":true}');
  await writeFile(path, encoded, { mode: 0o600 });
  assert.deepEqual(await readBoundedBytes(path, 4096, privateRecord), encoded);
  assert.equal(await readPlan(path), encoded.toString('utf8'));
  assert.equal(await readPlan(path, false), '{"ok":true}');
  await link(path, join(root, 'alias'));
  await assert.rejects(readPlan(path));
  await assert.rejects(readBoundedBytes(path, encoded.length - 1));
});

test('an unavailable runtime check does not poison the backend for a healthy later request', async () => {
  const path = await realpath(process.execPath);
  const stat = await lstat(path, { bigint: true });
  const identity = [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.mtimeNs, stat.ctimeNs].join(':');
  let verifications = 0;
  const backend = createBackend({
    async runtimeVerifier() {
      if (++verifications === 1) throw new Error('transient pin read error');
      return { path, identity };
    },
    async worker(binary) {
      assert.equal(binary, path);
      return { ok: true };
    },
  });
  assert.equal((await backend.call('kujo_discover', {}, {}, undefined, false)).code, 'admission_failed');
  assert.deepEqual(await backend.call('kujo_discover', {}, {}, undefined, false), { ok: true });
  assert.deepEqual(await backend.call('kujo_discover', {}, {}, undefined, false), { ok: true });
  assert.equal(verifications, 2);
});


test('factory case checksums are independently checked against retained case records', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kujo-factory-evidence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'evidence', 'cli-runtime-fixtur', 'case-0');
  await mkdir(folder, { recursive: true });
  const names = ['preflight.json', 'definition.json', 'execution-profile.json', 'effective.json', 'cleanup.json'];
  const body = '{"ok":true}';
  await Promise.all(names.map(name => writeFile(join(folder, name), body)));
  const workcellRecords = Object.fromEntries(names.map(name => [name, sha(body)]));
  const record = { index: 0, ok: true, evidence: 'case-0', workcellRecords };
  await verifyFactoryCases(root, [record]);
  await writeFile(join(folder, 'cleanup.json'), '{"ok":false}');
  await assert.rejects(verifyFactoryCases(root, [record]), /checksum changed/);
});
