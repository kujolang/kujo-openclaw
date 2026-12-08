import { mkdir, opendir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { artifactDirectory, lock, privateDirectory, runtimeUnchanged, sha, sourceState, validators, workspaceUnchanged } from './platform.mjs';
import { readBoundedBytes, singleLink } from './bounded-file.mjs';

const products = {
  kujo_packwrite_init: { pin: 'packwrite', entry: 'packwrite-init.kujo', source: 'prompt.md', input: 'prompt' },
  kujo_tribunal_review_mock: { pin: 'tribunal', entry: 'tribunal-mock.kujo', source: 'docket.md', input: 'document' },
};
export const documentArtifactTool = name => Object.hasOwn(products, name);

async function inventory(root, directory = root, prefix = '', files = {}) {
  if (await realpath(directory) !== directory) throw new Error('Unexpected artifact directory.');
  for await (const entry of await opendir(directory)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(entry.name)) throw new Error('Unsupported generated filename.');
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (prefix.split('/').length > 4) throw new Error('Unexpected artifact nesting.');
      await inventory(root, path, prefix + entry.name + '/', files);
    } else {
      if (!entry.isFile() || Object.keys(files).length >= 100) {
        throw new Error('Unexpected generated artifact.');
      }
      files[prefix + entry.name] = sha(await readBoundedBytes(path, 262144, singleLink));
    }
  }
  return files;
}

export async function handleDocumentArtifact({ config, request, options, approval, verified, worker, runId }) {
  const { input, tool, context } = request;
  if (!/^[0-9a-f]{64}$/.test(approval ?? '')) return { ok: false, code: 'approval_required' };
  const product = products[tool];
  const body = input[product.input];
  if (typeof body !== 'string' || Buffer.byteLength(body) > 24000 || !body.trim() ||
      product.pin === 'packwrite' && (typeof input.response_json !== 'string' || Buffer.byteLength(input.response_json) > 24000 || !input.response_json.trim()) ||
      product.pin === 'tribunal' && !['executioner-only', 'fast-two-model', 'strategic-five'].includes(input.panel ?? 'fast-two-model')) {
    return { ok: false, code: 'invalid_input' };
  }
  const pin = lock.sources[product.pin];
  if (await sourceState(product.pin, validators[product.pin], true) !== 'present') return { ok: false, code: 'dependency_unavailable' };
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
  const root = await privateDirectory(join(config.state, product.pin + '-runs'), true);
  let count = 0;
  for await (const _entry of await opendir(root)) {
    if (++count >= 128) return { ok: false, code: 'artifact_capacity' };
  }
  const run = join(root, runId);
  options.authorize();
  await mkdir(run, { mode: 0o700 });
  const file = join(run, product.source);
  try {
    await writeFile(file, body, { mode: 0o600, flag: 'wx' });
    const value = await worker(verified.path, product.entry,
      { response: input.response_json, panel: input.panel ?? 'fast-two-model' }, {
        ...options, cwd: run, moduleRoot: artifactDirectory(pin), validator: product.pin, revision: pin.revision,
        artifactWrite: product.pin, timeout: 55000,
      });
    if (!value.ok) return { ...value, run_id: runId };
    const directory = product.pin === 'packwrite' ? join(run, 'agent') : join(run, 'hearing', value.hearing_id);
    if (product.pin === 'tribunal' && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value.hearing_id ?? '')) {
      throw new Error('Unexpected hearing identifier.');
    }
    const evidence = await inventory(directory);
    if (!Object.keys(evidence).length) throw new Error('No canonical generated artifacts.');
    const result = { ...value, run_id: runId, evidence_sha256: evidence };
    await writeFile(join(run, 'admission.json'), JSON.stringify({ ...result, context, approval_sha256: approval,
      document_sha256: sha(body), ...(input.response_json ? { supplied_response_sha256: sha(input.response_json) } : {}) }),
    { mode: 0o600, flag: 'wx' });
    return result;
  } catch {
    return { ok: false, code: options.signal.aborted ? 'cancelled' : 'artifact_unconfirmed', run_id: runId };
  } finally {
    await rm(file, { force: true });
  }
}
