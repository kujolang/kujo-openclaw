import { execFile } from 'node:child_process';
import { readBoundedBytes, singleLink } from './bounded-file.mjs';
import { lstat, mkdir, mkdtemp, opendir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import {
  artifactDirectory, lock, privateDirectory, repositoryLayoutAllowed, runtimeUnchanged, safePath,
  sha, sourceState, validators, workspaceUnchanged,
} from './platform.mjs';
import { readPlan } from './workflows.mjs';

export const workcellProducts = Object.freeze({
  kujo_dispatch_checkpoint_decide: 'dispatch-decide',
  kujo_foreman_repair: 'foreman-repair',
  kujo_foreman_verify: 'foreman-verify',
  kujo_kennel_install: 'kennel-install',
  kujo_muzzle_run: 'muzzle-run',
  kujo_workflows_loop: 'workflow-loop',
});

const exec = promisify(execFile);
const failure = (code, message) => ({ ok: false, code, message });
const gitEnv = { PATH: safePath, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
  GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
const git = (directory, ...args) => exec('/usr/bin/git', ['--no-replace-objects', '-C', directory, ...args],
  { env: gitEnv, timeout: 30000, maxBuffer: 65536 });

export async function workcellDependencies() {
  return await sourceState('workcell', validators.workcell, true) === 'present'
    ? artifactDirectory(lock.sources.workcell) : null;
}

export async function engineIdentity(binary, socket) {
  const path = await realpath(binary);
  const endpoint = await realpath(socket);
  if (basename(path) !== 'docker' || endpoint.includes(':') || endpoint.includes('\\')) throw new Error('Use a local Docker CLI and socket.');
  const [cli, server] = await Promise.all([lstat(path, { bigint: true }), lstat(endpoint, { bigint: true })]);
  const uid = BigInt(process.getuid());
  if (!cli.isFile() || !(cli.mode & 0o100n) || (cli.mode & 0o022n) || ![0n, uid].includes(cli.uid) ||
      !server.isSocket() || ![0n, uid].includes(server.uid) || (server.mode & 0o002n)) {
    throw new Error('Docker CLI or Unix socket has an unsupported ownership or permissions layout.');
  }
  const identity = [cli.dev, cli.ino, cli.size, cli.mtimeNs, server.dev, server.ino].join(':');
  return { path, endpoint, identity };
}

export async function workcellCommit(repository) {
  const { stdout } = await git(repository, 'rev-parse', '--verify', 'HEAD^{commit}');
  const commit = stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Workcell requires a committed SHA-1 Git source.');
  await validateSourceTree(repository, commit);
  return commit;
}

async function validateSourceTree(repository, commit) {
  const { stdout } = await exec('/usr/bin/git', ['--no-replace-objects', '-C', repository, 'ls-tree',
    '--full-tree', '-r', '-l', '-z', commit], { env: gitEnv, timeout: 10000, maxBuffer: 1048576 });
  const entries = stdout.split('\0');
  if (entries.pop() !== '' || entries.length > 4096) throw new Error('Source commit exceeds the Workcell plan limits.');
  let bytes = 0;
  for (const entry of entries) {
    const match = /^100(?:644|755) blob [a-f0-9]{40} +([0-9]+)\t/.exec(entry);
    if (!match) throw new Error('Workcell source must contain regular committed files.');
    bytes += Number(match[1]);
    if (bytes > 67108864) throw new Error('Workcell source exceeds 64 MiB.');
  }
}

export async function stageGitSnapshot(repository, snapshot, commit) {
  if (!/^[a-f0-9]{40}$/.test(commit) || !await repositoryLayoutAllowed(repository)) {
    throw new Error('Expected a standalone Git checkout and exact commit.');
  }
  await validateSourceTree(repository, commit);
  await git(snapshot, 'init', '--quiet', '--template=');
  await git(snapshot, 'fetch', '--quiet', '--no-tags', '--depth=1', '--', repository, commit);
  await git(snapshot, 'checkout', '--quiet', '--detach', commit);
}

export async function inspectWorkcell(verified, worker, document, moduleRoot, options = {}) {
  return worker(verified.path, 'workcell-admission.kujo', { input: { document },
    source_runtimes: [lock.runtimes['linux-x64'].binary_sha256, lock.runtimes['linux-arm64'].binary_sha256] }, {
    ...options, moduleRoot, validator: 'workcell', revision: lock.sources.workcell.revision,
  });
}

async function workcellCli(binary, root, args, options) {
  try {
    const { stdout } = await exec(binary, ['run', join(root, 'main.kujo'), '--isolated-imports', '--', ...args], options);
    return JSON.parse(stdout);
  } catch (error) {
    if (typeof error.code === 'number' && error.stdout) {
      try { return JSON.parse(error.stdout); } catch {}
    }
    return null;
  }
}

async function doctor(record, config, source, verified, options) {
  const engine = await engineIdentity(record.engine.path, record.engine.endpoint).catch(() => null);
  if (engine?.identity !== record.engine.identity) {
    return failure('workcell_engine_changed', 'Rebind the plan to a verified local Docker endpoint.');
  }
  options.authorize();
  const root = await mkdtemp(join(config.state, 'home', 'workcell-doctor-'));
  try {
    // The canonical doctor runs Git status. Give it a private probe repository
    // with no checkout configuration, filters, tracked files or template hooks.
    const probe = join(root, 'probe');
    await mkdir(probe, { mode: 0o700 });
    await git(probe, 'init', '--quiet', '--template=');
    await git(probe, '-c', 'user.name=Kujo Workcell Probe', '-c', 'user.email=probe@kujo.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--quiet', '-m', 'Environment probe');
    await symlink(engine.path, join(root, 'docker'));
    options.authorize();
    const report = await workcellCli(verified.path, source, ['doctor', '--repo', probe, '--backend', 'docker', '--json'], {
      cwd: root, signal: options.signal, timeout: 35000, maxBuffer: 65536,
      env: { ...gitEnv, PATH: root + ':' + safePath, HOME: root, TMPDIR: root,
        DOCKER_HOST: 'unix://' + engine.endpoint, DOCKER_CONFIG: root, WORKCELL_PROJECT_DIR: source, KUJO: verified.path },
    });
    if (options.signal.aborted) return failure('cancelled', 'The diagnostic ended.');
    if (!Array.isArray(report?.checks) || report.checks.length < 8 || report.checks.length > 12 ||
        typeof report.ok !== 'boolean') {
      return failure('workcell_doctor_unconfirmed', 'The pinned Workcell diagnostic did not return a report.');
    }
    const labels = ['Kujo runtime', 'Git CLI', 'Docker CLI', 'Docker daemon', 'Docker security profiles',
      'Temporary directory', 'Temporary directory write',
      'Host platform', 'DOCKER_HOST override'];
    const checks = report.checks.filter(check => labels.includes(check?.name) &&
      ['passed', 'warning', 'blocked'].includes(check.status)).map(({ name, status }) => ({ name, status }));
    if (checks.length !== labels.length || new Set(checks.map(check => check.name)).size !== labels.length) {
      return failure('workcell_doctor_unconfirmed', 'The Workcell diagnostic checks changed.');
    }
    return { ok: true, ready: report.ok, backend: 'docker', scope: 'runtime_environment',
      checks, revision: lock.sources.workcell.revision };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function launch(record, config, runRoot, source, verified, options, admission) {
  const definition = join(runRoot, 'definition.json');
  const cancelFile = join(runRoot, 'cancel');
  const evidenceRoot = join(runRoot, 'evidence');
  const snapshot = join(runRoot, 'source');
  const host = join(runRoot, 'home');
  await Promise.all([mkdir(snapshot, { mode: 0o700 }), mkdir(host, { mode: 0o700 }),
    writeFile(definition, record.document, { flag: 'wx', mode: 0o600 }),
    writeFile(join(runRoot, 'admission.json'), JSON.stringify(admission), { flag: 'wx', mode: 0o600 })]);

  await stageGitSnapshot(config.repository, snapshot, record.commit);
  if (admission.kujo_source?.mode === 'run') {
    if (!(await lstat(join(snapshot, admission.kujo_source.entry))).isFile()) throw new Error('The pinned Kujo entry is missing.');
  } else if (admission.kujo_source?.mode === 'test') {
    let fixtures = 0;
    for await (const entry of await opendir(join(snapshot, 'tests'))) {
      if (entry.isFile() && entry.name.endsWith('.kujo')) {
        const expected = await lstat(join(snapshot, 'tests', entry.name.slice(0, -5) + '.out'));
        if (!expected.isFile()) throw new Error('Each approved test requires an expected-output file.');
        fixtures++;
      }
    }
    if (fixtures === 0) throw new Error('The bound commit contains no Kujo test fixtures.');
  }

  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) throw new Error('Authority changed.');
  const engine = await engineIdentity(record.engine.path, record.engine.endpoint);
  if (engine.identity !== record.engine.identity) throw new Error('Engine changed.');
  const bin = join(runRoot, 'bin');
  await mkdir(bin, { mode: 0o700 });
  await symlink(engine.path, join(bin, 'docker'));
  const env = { ...gitEnv, PATH: bin + ':' + safePath, HOME: host, TMPDIR: runRoot,
    DOCKER_HOST: 'unix://' + engine.endpoint, DOCKER_CONFIG: host, WORKCELL_PROJECT_DIR: source, KUJO: verified.path };
  const dockerOptions = { env, timeout: 10000, maxBuffer: 65536 };
  const dockerInfo = await exec(engine.path, ['info', '--format', '{{json .SecurityOptions}}'], dockerOptions);
  const features = JSON.parse(dockerInfo.stdout);
  if (!Array.isArray(features) || !features.includes('name=seccomp,profile=builtin') ||
      features.some(value => value === 'name=privileged')) throw new Error('Expected a local Docker engine with default seccomp.');
  options.authorize();
  const cancel = () => { void writeFile(cancelFile, '', { flag: 'wx', mode: 0o600 }).catch(() => {}); };
  options.signal.addEventListener('abort', cancel, { once: true });
  if (options.signal.aborted) cancel();
  let result;
  try {
    result = await workcellCli(verified.path, source, ['run', '--file', definition, '--repo', snapshot,
      '--output', evidenceRoot, '--no-pull', '--cancel-file', cancelFile, '--summary'],
    { cwd: runRoot, env, timeout: 240000, maxBuffer: 65536 });
  } finally {
    options.signal.removeEventListener('abort', cancel);
  }
  if (result?.schema_version !== 'workcell-run-summary/v1' ||
      !/^wc-[0-9a-f]{32}$/.test(result.run_id) || result.output_dir !== join(evidenceRoot, result.run_id)) {
    return failure('workcell_unconfirmed', 'Workcell did not confirm a result. Inspect local admission and engine state.');
  }
  const pointer = { workcell_run_id: result.run_id };
  const receipt = await verifyReceipt(verified, source, runRoot, pointer, admission);
  if (receipt.evidence_verified) {
    await writeFile(join(runRoot, 'result.json'), JSON.stringify(pointer), { flag: 'wx', mode: 0o600 });
    if (receipt.cleanup_complete) await rm(snapshot, { recursive: true, force: true });
  }
  return receipt;
}

async function readReceipt(path) {
  const bytes = await readBoundedBytes(path, 2097152, singleLink);
  return { hash: sha(bytes), value: JSON.parse(bytes) };
}

async function verifyReceipt(verified, source, runRoot, result, admission) {
  if (!/^wc-[0-9a-f]{32}$/.test(result.workcell_run_id)) return failure('workcell_unconfirmed', 'Invalid Workcell evidence ID.');
  await privateDirectory(join(runRoot, 'evidence')).catch(async () => {
    const path = join(runRoot, 'evidence');
    if (await realpath(path) !== path) throw new Error('Unexpected evidence layout.');
  });
  const directory = join(runRoot, 'evidence', result.workcell_run_id);
  if (await realpath(directory) !== directory) throw new Error('Unexpected evidence layout.');
  const verifiedResult = await workcellCli(verified.path, source, ['verify', '--run', directory, '--json'], {
    cwd: runRoot, env: { PATH: safePath, LANG: 'C', WORKCELL_PROJECT_DIR: source }, timeout: 12000, maxBuffer: 65536,
  });
  if (!verifiedResult?.ok) return failure('workcell_evidence_unverified', 'Canonical Workcell integrity verification failed.');
  const { value, hash } = await readReceipt(join(directory, 'receipt.json'));
  if (value.schema_version !== 'workcell-receipt/v1' || value.run_id !== result.workcell_run_id ||
      value.source_commit !== admission.source_commit || value.network_mode !== 'none' ||
      typeof value.container_image_digest !== 'string' || !value.container_image_digest.endsWith(admission.image_digest)) {
    return failure('workcell_evidence_unverified', 'Canonical receipt does not match the admitted source and image.');
  }
  const cleanup = value.cleanup_status === 'complete';
  const verifiedChecks = value.verification?.verification_succeeded === true;
  const workloadSucceeded = value.verification?.execution_succeeded === true;
  return { ok: value.final_status === 'completed' && workloadSucceeded && verifiedChecks && cleanup,
    workcell_run_id: value.run_id, backend: 'docker', workload_succeeded: workloadSucceeded,
    verification: verifiedChecks, cancelled: value.cancelled === true, timed_out: value.timeout === true,
    cleanup_complete: cleanup, evidence_verified: true, receipt_sha256: hash };
}

export async function handleWorkcell({ config, request, verified, worker, options, approval, runId }) {
  const source = await workcellDependencies();
  if (!source) return failure('dependency_unavailable', 'Provision pinned Workcell with operator setup.');
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
    return failure('authority_changed', 'The workspace binding or runtime changed.');
  }
  const workspace = sha(config.workspace_identity);
  const runs = join(config.state, 'workcell-runs');
  if (request.tool === 'kujo_workcell_receipt') {
    try {
      await privateDirectory(runs);
      const runRoot = await privateDirectory(join(runs, request.input.run_id));
      const admission = JSON.parse(await readPlan(join(runRoot, 'admission.json')));
      if (admission.workspace_sha256 !== workspace || admission.context.agent !== request.context.agent ||
          admission.context.session !== request.context.session) throw new Error('Scope mismatch.');
      const result = JSON.parse(await readPlan(join(runRoot, 'result.json')));
      options.authorize();
      return { ...await verifyReceipt(verified, source, runRoot, result, admission), run_id: request.input.run_id };
    } catch { return failure('workcell_evidence_unavailable', 'No verified result from this checkout and agent session.'); }
  }
  const planDirectory = join(config.state, 'workcell-plans', workspace);
  await privateDirectory(join(config.state, 'workcell-plans'));
  await privateDirectory(planDirectory);
  const raw = await readPlan(join(planDirectory, request.input.plan_id + '.json'));
  const record = JSON.parse(raw);
  const inspect = await inspectWorkcell(verified, worker, record.document, source, options);
  if (!inspect.ok) return inspect;
  const plan = { plan_id: request.input.plan_id, plan_sha256: sha(raw), workspace_sha256: workspace,
    source_commit: record.commit, image_digest: inspect.image_digest, timeout_ms: inspect.timeout_ms, network: 'none' };
  const sourceTool = ['kujo_source_execute', 'kujo_runtime_source_run', 'kujo_source_workcell_plan'].includes(request.tool);
  if (sourceTool) {
    const operation = inspect.kujo_source;
    if (!['run', 'test'].includes(operation?.mode) ||
        request.tool === 'kujo_runtime_source_run' && operation.mode !== 'run') {
      return failure('source_plan_denied', 'Bind the exact pinned Kujo run or test Workcell definition.');
    }
    plan.kujo_source = operation;
    if (request.tool === 'kujo_source_workcell_plan') return { ok: true, ...plan };
  }
  const productMode = workcellProducts[request.tool];
  if (productMode && inspect.kujo_product?.mode !== productMode) {
    return failure('product_plan_denied', 'Bind the exact typed Workcell definition for this Kujo operation.');
  }
  if (inspect.kujo_product?.mode) {
    plan.kujo_product = inspect.kujo_product;
    if (request.tool === 'kujo_workcell_run') return failure('product_plan_denied', 'Use the named product tool for this reviewed plan.');
  }
  if (request.tool === 'kujo_workcell_plan') return { ok: true, ...plan };
  if (request.tool === 'kujo_workcell_doctor') return doctor(record, config, source, verified, options);
  if (!approval) return failure('approval_required', 'OpenClaw must approve this exact plan.');
  if (plan.plan_sha256 !== request.input.plan_sha256 || workspace !== request.input.workspace_sha256 ||
      !await repositoryLayoutAllowed(config.repository)) {
    return failure('workcell_plan_changed', 'Inspect the valid bound plan and request approval again.');
  }
  const admission = { ...plan, context: request.context, approval_digest: approval };
  await privateDirectory(runs, true);
  let count = 0;
  for await (const entry of await opendir(runs)) {
    if (entry.isDirectory() && ++count >= 256) return failure('workcell_capacity', 'Archive terminal Workcell runs before starting a new one.');
  }
  const runRoot = join(runs, runId);
  options.authorize();
  await mkdir(runRoot, { mode: 0o700 });
  try {
    return { ...await launch(record, config, runRoot, source, verified, options, admission), run_id: runId,
      ...(sourceTool ? { kujo_source: plan.kujo_source } : {}),
      ...(productMode ? { kujo_product: plan.kujo_product } : {}) };
  } catch {
    return { ...failure('workcell_unconfirmed', 'Workcell did not confirm completion. Check local evidence before retrying.'), run_id: runId };
  }
}
