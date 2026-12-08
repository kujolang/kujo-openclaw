import { execFile } from 'node:child_process';
import { lstat, mkdir, opendir, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { artifactDirectory, lock, privateDirectory, runtimeUnchanged, safePath,
  sha, sourceState, validators, workspaceUnchanged } from './platform.mjs';
import { readPlan } from './workflows.mjs';
import { readBoundedBytes, singleLink } from './bounded-file.mjs';

const exec = promisify(execFile);
const maxLog = 32768;
const namePattern = /^[a-z][a-z0-9_-]{0,62}$/;
const digestPattern = /^[a-f0-9]{64}$/;

export async function captureSource(config, path) {
  const file = resolve(path);
  const name = relative(config.repository, file);
  if (!name || isAbsolute(name) || name.split('/').some(part => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(part)) ||
    !/\.(?:log|txt)$/.test(name) || await realpath(file) !== file) throw new Error('Use a regular log inside the bound checkout.');
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid()) || (before.mode & 0o022n) !== 0n) {
    throw new Error('Use an operator-owned, single-link log.');
  }
  const log = await readPlan(file, false, maxLog);
  const after = await lstat(file, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs || before.size !== BigInt(Buffer.byteLength(log)) || !log) {
    throw new Error('The bounded log changed or has unsupported encoding.');
  }
  return { log, path: name, sha256: sha(log) };
}

const safeConfig = `redact = true
[git]
include_status = false
include_diff_stat = false
include_recent_commits = 0
include_untracked = false
[environment]
include_os = false
include_runtime_versions = false
include_package_manager = false
include_ci_context = false
`;

export async function handleCasefile({ request, config, verified, options, approval, runId }) {
  const { input, context, tool } = request;
  if (!namePattern.test(input.log_id ?? '')) return { ok: false, code: 'invalid_log_id' };
  let binding;
  try {
    const plans = await privateDirectory(join(config.state, 'casefile-plans'));
    binding = JSON.parse(await readPlan(join(plans, input.log_id + '.json')));
    if (typeof binding.path !== 'string' || !digestPattern.test(binding.sha256)) throw new Error('Invalid binding');
  } catch {
    return { ok: false, code: 'casefile_log_unbound', message: 'Use operator bind-casefile-log before capturing.' };
  }
  if (!await runtimeUnchanged(verified) || !await workspaceUnchanged(config)) return { ok: false, code: 'authority_changed' };
  if (tool === 'kujo_casefile_log') {
    options.authorize();
    return { ok: true, log_id: input.log_id, log_sha256: binding.sha256 };
  }
  if (!digestPattern.test(approval ?? '')) return { ok: false, code: 'approval_required' };
  if (input.log_sha256 !== binding.sha256) return { ok: false, code: 'casefile_log_changed' };
  const pin = lock.sources.casefile;
  if (await sourceState('casefile', validators.casefile, true) !== 'present') return { ok: false, code: 'dependency_unavailable' };
  let source;
  try { source = await captureSource(config, join(config.repository, binding.path)); }
  catch { return { ok: false, code: 'casefile_log_changed' }; }
  if (source.sha256 !== binding.sha256) return { ok: false, code: 'casefile_log_changed' };
  const root = await privateDirectory(join(config.state, 'casefile-runs'), true);
  let count = 0;
  for await (const _entry of await opendir(root)) {
    if (++count >= 256) return { ok: false, code: 'casefile_capacity' };
  }
  const run = join(root, runId);
  options.authorize();
  await mkdir(run, { mode: 0o700 });
  const raw = join(run, 'capture.log');
  try {
    await writeFile(join(run, 'casefile.toml'), safeConfig, { mode: 0o600, flag: 'wx' });
    await writeFile(join(run, 'admission.json'), JSON.stringify({ log_id: input.log_id, log_sha256: binding.sha256,
      approval_sha256: approval, openclaw: context, revision: pin.revision }), { mode: 0o600, flag: 'wx' });
    await writeFile(raw, source.log, { mode: 0o600, flag: 'wx' });
    if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed', run_id: runId };
    options.authorize();
    const moduleRoot = artifactDirectory(pin);
    const { stdout } = await exec(verified.path, ['run', join(moduleRoot, 'casefile.kujo'), '--interpreter',
      '--isolated-imports', '--untrusted', '--allow-fs-read', '--allow-fs-write', '--allow-process-exec',
      '--allow-env-read', '--allow-clock', '--', 'capture', '--format', 'json', '--from-log', 'capture.log',
      '--max-log-bytes', String(maxLog), '--output-dir', 'evidence'], {
      cwd: run, env: { PATH: safePath, LANG: 'C', HOME: run, KUJO_MODULE_PATH: moduleRoot,
        GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      signal: options.signal, timeout: 26000, maxBuffer: 65536,
    });
    const result = JSON.parse(stdout);
    const id = result.case?.id;
    if (typeof id !== 'string' || !/^\d{4}-\d{2}-\d{2}-\d{6}-case(?:-\d+)?$/.test(id) ||
        result.case.mode !== 'log' || result.command?.exit_code !== null ||
        result.security?.redaction_enabled !== true || result.logs?.truncated !== false ||
        result.repository?.is_git_repo !== false || result.case.path !== join(run, 'evidence', id)) {
      return { ok: false, code: 'casefile_evidence_unconfirmed', run_id: runId };
    }
    const artifact = join(run, 'evidence', id);
    if (await realpath(artifact) !== artifact) throw new Error('Unexpected Casefile evidence directory');
    const files = {};
    for (const leaf of ['case.json', 'case.md', 'combined.log', 'handoff.md', 'reproduction.md']) {
      files[leaf] = sha(await readBoundedBytes(join(artifact, leaf), 131072, singleLink));
    }
    return { ok: true, run_id: runId, case_id: id, evidence_sha256: files, log_sha256: binding.sha256,
      classification: ['low', 'medium', 'high', 'critical', 'unknown'].includes(result.classification?.severity)
        ? result.classification.severity : 'unknown',
      redactions: Number.isSafeInteger(result.security.redaction_count) ? result.security.redaction_count : 0,
      command_executed: false, upstream_revision: pin.revision };
  } catch {
    return { ok: false, code: options.signal.aborted ? 'cancelled' : 'casefile_evidence_unconfirmed', run_id: runId };
  } finally {
    await rm(raw, { force: true });
  }
}
