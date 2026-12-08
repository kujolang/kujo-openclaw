import { execFile } from 'node:child_process';
import { mkdir, opendir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { artifactDirectory, lock, privateDirectory, runtimeUnchanged, safePath,
  sha, sourceState, validators, workspaceUnchanged } from './platform.mjs';
import { stageGitSnapshot } from './workcell-runs.mjs';
import { readBoundedBytes, singleLink } from './bounded-file.mjs';

const exec = promisify(execFile);
const products = {
  kujo_scout_inspect: 'scout',
  kujo_scent_pack: 'scent',
};

export function isScanProduct(tool) {
  return Object.hasOwn(products, tool);
}

async function summarizeArtifacts(path, names) {
  const hashes = {};
  if (await realpath(path) !== path) throw new Error('Unexpected evidence path.');
  for (const name of names) {
    hashes[name] = sha(await readBoundedBytes(join(path, name), 1048576, singleLink));
  }
  return hashes;
}

export async function handleScanProduct({ config, request, options, verified, approval, runId }) {
  const { input, tool, context } = request;
  const name = products[tool];
  const readOnly = name === 'scent' && input.dry_run === true;
  if (!readOnly && !/^[0-9a-f]{64}$/.test(approval ?? '')) return { ok: false, code: 'approval_required' };
  if (!/^[0-9a-f]{40}$/.test(input.commit ?? '')) return { ok: false, code: 'invalid_commit' };
  if (name === 'scent' && (typeof input.task !== 'string' || input.task.length > 1000 || !input.task.trim() ||
      input.budget !== undefined && (!Number.isSafeInteger(input.budget) || input.budget < 256 || input.budget > 30000))) {
    return { ok: false, code: 'invalid_input' };
  }
  if (await sourceState(name, validators[name], true) !== 'present') return { ok: false, code: 'dependency_unavailable' };
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
  const pin = lock.sources[name];
  const root = await privateDirectory(join(config.state, name + '-runs'), true);
  let count = 0;
  for await (const _entry of await opendir(root)) {
    if (++count >= 128) return { ok: false, code: 'scan_capacity' };
  }
  const run = join(root, runId);
  const snapshot = join(run, 'checkout');
  const output = join(run, 'evidence');
  options.authorize();
  await mkdir(run, { mode: 0o700 });
  try {
    await mkdir(snapshot, { mode: 0o700 });
    await stageGitSnapshot(config.repository, snapshot, input.commit);
    if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
    const moduleRoot = artifactDirectory(pin);
    const argv = ['run', join(moduleRoot, validators[name]), '--interpreter', '--isolated-imports', '--untrusted',
      '--allow-fs-read', '--allow-clock', '--allow-random', '--allow-env-read'];
    if (!readOnly) argv.push('--allow-fs-write');
    if (name === 'scent') argv.push('--allow-process-exec');
    const args = name === 'scent'
      ? ['pack', '--task', input.task, '--out', output, '--budget', String(input.budget ?? 12000), '--max-files', '24',
        '--max-file-bytes', '12000', '--format', 'both', '--json', ...(readOnly ? ['--dry-run'] : [])]
      : ['.', '--output', output, '--quick', '--strict', '--max-depth', '8'];
    options.authorize();
    const { stdout } = await exec(verified.path, [...argv, '--', ...args], {
      cwd: snapshot, signal: options.signal, timeout: 32000, maxBuffer: 65536,
      env: { PATH: safePath, LANG: 'C', HOME: run, KUJO_MODULE_PATH: moduleRoot, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '' },
    });
    let summary;
    if (name === 'scent') {
      const result = JSON.parse(stdout);
      if (!Number.isSafeInteger(result.included_files) || !Number.isSafeInteger(result.estimated_tokens) ||
          result.output_dir !== output) throw new Error('Unexpected Scent result.');
      summary = { included_files: result.included_files, estimated_tokens: result.estimated_tokens, budget: result.budget };
      if (readOnly) return { ok: true, ...summary, dry_run: true, commit: input.commit, source_revision: pin.revision };
      summary.evidence_sha256 = await summarizeArtifacts(output, ['context.md', 'context.json', 'manifest.json', 'redactions.json']);
    } else {
      const runs = [];
      for await (const item of await opendir(output)) {
        if (!item.isDirectory() || runs.length || !/^checkout-[a-z0-9-]{10,100}$/.test(item.name)) throw new Error('Unexpected Scout evidence directory.');
        runs.push(item.name);
      }
      if (runs.length !== 1) throw new Error('Missing Scout evidence.');
      summary = { scan_id: runs[0], evidence_sha256: await summarizeArtifacts(join(output, runs[0]), ['scan_manifest.json', 'intelligence.json']) };
    }
    const result = { ok: true, ...summary, run_id: runId, commit: input.commit, source_revision: pin.revision };
    await writeFile(join(run, 'admission.json'), JSON.stringify({ ...result, context, approval_sha256: approval }), { flag: 'wx', mode: 0o600 });
    return result;
  } catch {
    return { ok: false, code: options.signal.aborted ? 'cancelled' : 'scan_unconfirmed', ...(readOnly ? {} : { run_id: runId }) };
  } finally {
    await rm(readOnly ? run : snapshot, { recursive: true, force: true });
  }
}
