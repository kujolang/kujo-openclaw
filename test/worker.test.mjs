import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runWorker } from '../src/host/worker.mjs';

async function worker(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'kujo-worker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture');
  await writeFile(path, '#!/bin/sh\n' + body, { mode: 0o700 });
  return path;
}

test('worker rejects malformed output and suppresses child failure diagnostics', async t => {
  const broken = await worker(t, 'echo INVALID; echo PRIVATE_FIXTURE_SENTINEL >&2\n');
  const result = await runWorker(broken, 'unused', {});
  assert.equal(result.code, 'invalid_result');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE_SENTINEL|INVALID/);
});

test('worker requires UTF-8 while preserving valid Unicode in results', async t => {
  const broken = await worker(t, "printf '{\"value\":\"\\377\"}\\n'\n");
  assert.equal((await runWorker(broken, 'unused', {})).code, 'invalid_result');

  const valid = await worker(t, "printf '{\"value\":\"Café �\"}\\n'\n");
  assert.deepEqual(await runWorker(valid, 'unused', {}), { value: 'Café �' });
});

test('worker wall clock timeout terminates a process group', async t => {
  const slow = await worker(t, 'sleep 30 & wait\n');
  assert.equal((await runWorker(slow, 'unused', {}, { timeout: 80 })).code, 'deadline_exceeded');
});

test('worker responds to pre-abort and in-flight cancellation', async t => {
  const path = await worker(t, 'sleep 30 & wait\n');
  const controller = new AbortController();
  const result = runWorker(path, 'unused', {}, { signal: controller.signal });
  controller.abort('secret reason');
  assert.equal((await result).code, 'cancelled');
  assert.equal((await runWorker(path, 'unused', {}, { signal: controller.signal })).code, 'cancelled');
});

test('worker caps output and rejects revoked authority before spawning', async t => {
  const noisy = await worker(t, 'yes fixture\n');
  assert.equal((await runWorker(noisy, 'unused', {})).code, 'output_limit');
  assert.throws(() => runWorker(noisy, 'unused', {}, { authorize() { throw new Error('revoked'); } }), /revoked/);
});

test('worker checks request size before launch and requires a structured response', async t => {
  const nonObject = await worker(t, "printf 'null\\n'\n");
  assert.equal((await runWorker(nonObject, 'unused', {})).code, 'invalid_result');
  let authorized = false;
  const result = await runWorker(nonObject, 'unused', { document: 'Ω'.repeat(131072) }, {
    authorize() { authorized = true; },
  });
  assert.equal(result.code, 'request_limit');
  assert.equal(authorized, false);
});
