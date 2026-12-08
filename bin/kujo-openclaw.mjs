#!/usr/bin/env node
import { verifySourceTree } from '../src/host/source-integrity.mjs';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { copyFile, link, lstat, mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  artifactDirectory, base, lock, privateDirectory, workspaceConfig,
  runtimeUnchanged, plugin, safePath, sha, sourceEntries, sourceState, validators, target, trustedGitDirectory, verifiedFile, verifyRuntime, workspacePaths,
} from '../src/host/platform.mjs';

const run = promisify(execFile);
const upstream = { PATH: safePath, LANG: 'C' };
async function download(stage, pin) {
  const archive = join(stage, pin.asset);
  const offline = process.env.KUJO_OPENCLAW_OFFLINE_ARTIFACTS;
  if (offline) {
    const source = join(resolve(offline), pin.asset);
    const stat = await lstat(source);
    if (!stat.isFile()) throw new Error(`Missing offline artifact: ${pin.asset}`);
    if (stat.size !== pin.bytes) throw new Error(`Dependency integrity check failed for ${pin.asset}: unexpected size.`);
    await copyFile(source, archive, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  } else {
    await run('/usr/bin/curl', ['-q', '--proto', '=https', '--proto-redir', '=https', '--fail',
      '--location', '--silent', '--show-error', '--max-time', '120', '--max-filesize', String(pin.bytes),
      '--output', archive, pin.url], { timeout: 125000, env: upstream });
  }
  if (!await verifiedFile(archive, pin.bytes, pin.sha256)) {
    throw new Error(`Dependency integrity check failed for ${pin.asset}.`);
  }
  return archive;
}

async function matchesArtifact(root, pin, entry, runtime) {
  const path = join(root, entry);
  if (!(await lstat(path)).isFile()) return false;
  return runtime ? Boolean(await verifiedFile(path, pin.binary_bytes, pin.binary_sha256)) : verifySourceTree(root, pin);
}

async function installArtifact(pin, entry, runtime = false) {
  const destination = artifactDirectory(pin);
  const parent = dirname(destination);
  await privateDirectory(parent, true);
  const stage = await mkdtemp(join(parent, '.stage-'));
  try {
    const archive = await download(stage, pin);
    const content = await privateDirectory(join(stage, 'content'), true);
    await run('/usr/bin/tar', ['-xzf', archive, '-C', content, '--no-same-owner',
      ...(!runtime ? ['--strip-components=1'] : [])], { timeout: 30000, env: upstream });
    if (!await matchesArtifact(content, pin, entry, runtime)) {
      throw new Error(`Pinned asset did not contain its expected entry: ${entry}.`);
    }
    try { await rename(content, destination); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      await privateDirectory(destination);
      if (!await matchesArtifact(destination, pin, entry, runtime)) {
        throw new Error(`An existing cached asset at ${destination} needs operator review.`);
      }
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function plan(ship, validate) {
  const pin = lock.runtimes[target];
  if (!pin) throw new Error(`Unsupported local execution target: ${target}.`);
  const sources = Object.entries(sourceEntries).filter(([repo]) => repo !== 'shipcheck' || ship);
  if (validate) sources.push(...Object.entries(validators));
  const [reuse, states] = await Promise.all([
    verifyRuntime(),
    Promise.all(sources.map(([repo, entry]) => sourceState(repo, entry, true))),
  ]);
  const steps = [];
  if (!reuse) steps.push({ pin, entry: 'kujo', runtime: true });
  for (const [index, [repo, entry]] of sources.entries()) {
    const pin = lock.sources[repo];
    const state = states[index];
    if (state === 'modified') {
      throw new Error(`Cached ${repo} source failed integrity checks. Move ${artifactDirectory(pin)} aside and rerun setup.`);
    }
    if (state === 'missing') steps.push({ pin, entry });
  }
  return { reuse, steps };
}

async function configure({ root, identity }, ship) {
  await privateDirectory(join(base, 'workspaces'), true);
  const paths = workspacePaths(root);
  await privateDirectory(paths.state, true);
  for (const sub of ['receipts', 'audit', 'home']) await privateDirectory(join(paths.state, sub), true);
  const staged = await mkdtemp(join(paths.state, '.config-'));
  try {
    const config = { schema: 'kujo.openclaw.workspace/v1', repository: root, workspace_identity: identity,
      ship };
    const file = join(staged, 'config.json');
    await writeFile(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(file, paths.config);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

async function publishFile(directory, name, content) {
  const staged = await mkdtemp(join(directory, '.stage-'));
  try {
    const file = join(staged, 'content');
    await writeFile(file, content, { mode: 0o600, flag: 'wx' });
    await link(file, join(directory, name));
  } finally { await rm(staged, { recursive: true, force: true }); }
}

async function stageAgents(destination, result) {
  // Claim the directory exclusively before writing anything. The generated patch does not touch OpenClaw.
  await mkdir(destination, { mode: 0o700 });
  try {
    const entries = {};
    for (const agent of result.agents) {
      if (!/^[a-z][a-z0-9_-]{0,62}$/.test(agent.id) || Object.hasOwn(entries, agent.id)) {
        throw new Error('Invalid or duplicate OpenClaw agent identifier.');
      }
      const workspace = join(destination, agent.id);
      await mkdir(workspace, { mode: 0o700 });
      await writeFile(join(workspace, 'AGENTS.md'), agent.instructions, { mode: 0o600, flag: 'wx' });
      entries[agent.id] = { name: agent.name, workspace, tools: { deny: ['*'] } };
    }
    const patchFile = join(destination, 'openclaw.patch.json');
    await writeFile(patchFile, JSON.stringify({ agents: { entries } }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    return { ok: true, selection: result.selection, agentIds: Object.keys(entries), patchFile };
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const [command = 'help', ...args] = process.argv.slice(2);
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, ship: { type: 'boolean', default: false }, validators: { type: 'boolean', default: false },
    factory: { type: 'string' }, 'export-directory': { type: 'string' }, 'manifest-sha256': { type: 'string' },
    'factory-root': { type: 'string' }, 'source-file': { type: 'string' }, 'cases-file': { type: 'string' },
    'operation-selection': { type: 'string' },
    image: { type: 'string' }, 'image-platform': { type: 'string' }, mode: { type: 'string' }, file: { type: 'string' },
    'docker-bin': { type: 'string' }, 'docker-socket': { type: 'string' },
    registry: { type: 'string' }, select: { type: 'string' }, 'plan-file': { type: 'string' }, dest: { type: 'string' },
  } });
  if (command === 'help') return { commands: ['plan [--ship] [--validators]', 'setup --workspace PATH [--ship] [--validators]', 'bind-workflow --workspace PATH --plan-file PATH', 'bind-casefile-log --workspace PATH --source-file LOG_PATH --select LOG_ID', 'plan-source-workcell --image NAME@SHA256 --image-platform linux-x64|linux-arm64 --mode run|test|dispatch-decide|foreman-repair|foreman-verify|kennel-install|muzzle-run|workflow-loop [--file RELATIVE_KUJO_FILE] [--operation-selection SELECTION]', 'bind-workcell --workspace PATH --plan-file PATH --select PLAN_ID --docker-bin PATH --docker-socket PATH', 'bind-software-verification --workspace PATH --factory-root PATH --source-file PATH --cases-file PATH --select ID --docker-bin PATH --docker-socket PATH', 'bind-factory-export --workspace PATH --factory ID --export-directory PATH --manifest-sha256 HEX --select EXPORT_ID', 'disable-workspace --workspace CANONICAL_PATH', 'render-agents --registry CHECKOUT --select ID_OR_TEAM_OR_ALL', 'stage-agents --registry CHECKOUT --select ID_OR_TEAM_OR_ALL --dest NEW_DIRECTORY'] };
  if (command === 'render-agents' || command === 'stage-agents') {
    if (!values.registry || !values.select || !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(values.select)) {
      throw new Error('Provide --registry and --select with an agent ID, team ID or all.');
    }
    const verified = await verifyRuntime();
    if (!verified) throw new Error('Install the pinned Kujo runtime first. See plan.');
    const registry = await realpath(values.registry);
    const { runWorker } = await import('../src/host/worker.mjs');
    const result = await runWorker(verified.path, 'render-agents.kujo', {
      plugin, registry, selection: values.select,
    }, { maxOutput: 1048576 });
    if (!result.ok) throw new Error(result.message);
    if (command === 'render-agents') return result;
    if (!values.dest) throw new Error('Provide --dest with a new staging directory.');
    const destination = resolve(values.dest);
    return stageAgents(destination, result);
  }
  if (command === 'bind-factory-export') {
    const { localExport, supportedFactories } = await import('../src/host/factory-exports.mjs');
    const digest = values['manifest-sha256'];
    if (!values.workspace || !values['export-directory'] || !supportedFactories.includes(values.factory) ||
        !/^[a-z][a-z0-9_-]{0,62}$/.test(values.select ?? '') || !/^[0-9a-f]{64}$/.test(digest ?? '')) {
      throw new Error('Provide the bound workspace, supported factory, local export directory, named selection and reviewed manifest digest.');
    }
    const config = await workspaceConfig(await trustedGitDirectory(resolve(values.workspace)));
    const runtime = await verifyRuntime();
    if (!runtime) throw new Error('Install the pinned Kujo runtime first.');
    const selection = { factory_id: values.factory, manifest_sha256: digest, ...await localExport(values['export-directory']) };
    const { runWorker } = await import('../src/host/worker.mjs');
    const verified = await runWorker(runtime.path, 'factory-export.kujo', selection);
    if (!verified.ok) throw new Error(verified.message);
    const root = await privateDirectory(join(config.state, 'factory-exports'), true);
    const directory = await privateDirectory(join(root, sha(config.workspace_identity)), true);
    await publishFile(directory, values.select + '.json', JSON.stringify(selection));
    return { ...verified, export_id: values.select };
  }
  if (command === 'bind-software-verification') {
    if (!values.workspace || !values['factory-root'] || !values['source-file'] || !values['cases-file'] ||
        !values['docker-bin'] || !values['docker-socket'] || !/^[a-z][a-z0-9_-]{0,62}$/.test(values.select ?? '')) {
      throw new Error('Provide the bound workspace, pinned factory, Python source, reviewed cases and local Docker configuration.');
    }
    const { factoryInputs, factoryInstallation } = await import('../src/host/factory-runs.mjs');
    const { engineIdentity } = await import('../src/host/workcell-runs.mjs');
    const { readPlan } = await import('../src/host/workflows.mjs');
    const config = await workspaceConfig(await trustedGitDirectory(resolve(values.workspace)));
    const source = await readPlan(resolve(values['source-file']), false);
    const cases = factoryInputs(source, await readPlan(resolve(values['cases-file']), false));
    const factory = await factoryInstallation(values['factory-root'], config.repository);
    const engine = await engineIdentity(values['docker-bin'], values['docker-socket']);
    const raw = JSON.stringify({ source, cases, factory, engine });
    if (Buffer.byteLength(raw) > 32768) throw new Error('Factory plan record exceeds 32 KiB.');
    const workspace = sha(config.workspace_identity);
    const root = await privateDirectory(join(config.state, 'factory-plans'), true);
    const directory = await privateDirectory(join(root, workspace), true);
    await publishFile(directory, values.select + '.json', raw);
    return { ok: true, plan_id: values.select, plan_sha256: sha(raw), workspace_sha256: workspace };
  }
  if (command === 'plan-source-workcell') {
    const platform = values['image-platform'];
    if (!['linux-x64', 'linux-arm64'].includes(platform) || !values.image) {
      throw new Error('Provide a local immutable image and its Linux platform.');
    }
    const runtime = await verifyRuntime();
    if (!runtime) throw new Error('Provision the pinned Kujo runtime before creating a source plan.');
    const { runWorker } = await import('../src/host/worker.mjs');
    const built = await runWorker(runtime.path, 'source-workcell-plan.kujo', {
      image: values.image, mode: values.mode ?? 'run', file: values.file ?? '', selection: values['operation-selection'] ?? '',
      runtime_sha256: lock.runtimes[platform].binary_sha256,
    });
    if (!built.ok) throw new Error(built.message);
    return built.definition;
  }
  if (command === 'bind-workcell') {
    if (!values.workspace || !values['plan-file'] || !values['docker-bin'] || !values['docker-socket'] ||
        !/^[a-z][a-z0-9_-]{0,62}$/.test(values.select ?? '')) {
      throw new Error('Provide a bound workspace, Workcell definition, selection, Docker CLI and local socket.');
    }
    const { engineIdentity, inspectWorkcell, workcellCommit, workcellDependencies } = await import('../src/host/workcell-runs.mjs');
    const { readPlan } = await import('../src/host/workflows.mjs');
    const { runWorker } = await import('../src/host/worker.mjs');
    const config = await workspaceConfig(await trustedGitDirectory(resolve(values.workspace)));
    const runtime = await verifyRuntime();
    const source = await workcellDependencies();
    if (!runtime || !source) throw new Error('Provision the pinned runtime and Workcell with operator setup.');
    const document = await readPlan(resolve(values['plan-file']), false);
    const inspected = await inspectWorkcell(runtime, runWorker, document, source);
    if (!inspected.ok) throw new Error(inspected.message);
    const commit = await workcellCommit(config.repository);
    const engine = await engineIdentity(values['docker-bin'], values['docker-socket']);
    const raw = JSON.stringify({ document, commit, engine });
    if (Buffer.byteLength(raw) > 32768) throw new Error('Workcell plan record exceeds 32 KiB.');
    const workspace = sha(config.workspace_identity);
    const root = await privateDirectory(join(config.state, 'workcell-plans'), true);
    const plans = await privateDirectory(join(root, workspace), true);
    await publishFile(plans, values.select + '.json', raw);
    return { ...inspected, plan_id: values.select, plan_sha256: sha(raw), workspace_sha256: workspace, source_commit: commit };
  }
  if (command === 'bind-casefile-log') {
    if (!values.workspace || !values['source-file'] || !/^[a-z][a-z0-9_-]{0,62}$/.test(values.select ?? '')) {
      throw new Error('Provide a bound workspace, local log file and log ID.');
    }
    const config = await workspaceConfig(await trustedGitDirectory(resolve(values.workspace)));
    const { captureSource } = await import('../src/host/casefile.mjs');
    const source = await captureSource(config, values['source-file']);
    const plans = await privateDirectory(join(config.state, 'casefile-plans'), true);
    await publishFile(plans, values.select + '.json', JSON.stringify({ path: source.path, sha256: source.sha256 }));
    return { ok: true, log_id: values.select, log_sha256: source.sha256 };
  }
  if (command === 'bind-workflow') {
    if (!values.workspace || !values['plan-file']) throw new Error('Provide --workspace and --plan-file.');
    const config = await workspaceConfig(await trustedGitDirectory(resolve(values.workspace)));
    const runtime = await verifyRuntime();
    if (!runtime || await sourceState('dispatch', validators.dispatch, true) !== 'present') {
      throw new Error('Run operator setup with --validators before binding a workflow.');
    }
    const { readPlan } = await import('../src/host/workflows.mjs');
    const { runWorker } = await import('../src/host/worker.mjs');
    const plan = await readPlan(resolve(values['plan-file']), false);
    const pin = lock.sources.dispatch;
    const inspected = await runWorker(runtime.path, 'workflow.kujo', { tool: 'kujo_workflow_inspect', plan },
      { moduleRoot: artifactDirectory(pin), validator: 'dispatch', revision: pin.revision });
    if (!inspected.ok || !/^[a-z][a-z0-9_-]{0,62}$/.test(inspected.workflow_id)) {
      throw new Error(inspected.message ?? 'Workflow validation failed.');
    }
    const root = await privateDirectory(join(config.state, 'workflow-plans'), true);
    const plans = await privateDirectory(join(root, sha(config.workspace_identity)), true);
    await privateDirectory(join(config.state, 'workflow-runs'), true);
    await publishFile(plans, inspected.workflow_id + '.json', plan);
    return { ...inspected, workspace: config.repository };
  }
  if (command === 'disable-workspace') {
    if (!values.workspace) throw new Error('Provide the canonical --workspace path reported by setup.');
    const paths = workspacePaths(resolve(values.workspace));
    try {
      await privateDirectory(base);
      await privateDirectory(join(base, 'workspaces'));
      await privateDirectory(paths.state);
      await unlink(paths.config);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { workspace: 'disabled', retainedReceipts: join(paths.state, 'receipts') };
  }
  if (!['plan', 'setup'].includes(command)) throw new Error('Use help to list commands.');
  let repository;
  if (command === 'setup') {
    if (!values.workspace) throw new Error('Setup requires an operator-selected --workspace.');
    repository = await trustedGitDirectory(resolve(values.workspace));
  }
  const { reuse, steps } = await plan(values.ship, values.validators);
  const summary = { target, runtime: lock.runtime_version, pinnedRuntimeReused: Boolean(reuse),
    downloadBytes: steps.reduce((sum, item) => sum + item.pin.bytes, 0),
    artifacts: steps.map(({ pin }) => ({ asset: pin.asset, sha256: pin.sha256 })) };
  if (!repository) return summary;
  await run('/usr/bin/git', ['--version'], { env: upstream, timeout: 5000 });
  await privateDirectory(base, true);
  for (const { pin, entry, runtime } of steps) await installArtifact(pin, entry, runtime);
  if ((!reuse || !await runtimeUnchanged(reuse)) && !await verifyRuntime()) throw new Error('Pinned runtime verification failed.');
  const current = await trustedGitDirectory(repository.root);
  if (current.identity !== repository.identity) throw new Error('Checkout changed during setup. Confirm it and retry.');
  await configure(current, values.ship);
  return { ...summary, workspace: current.root, receipts: join(workspacePaths(current.root).state, 'receipts'),
    next: 'Configure reviewAgents, allow the desired tools and call kujo_doctor in OpenClaw.' };
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
