import { privateRecord, readBoundedBytes } from './bounded-file.mjs';
import { mkdir, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { artifactDirectory, lock, privateDirectory, runtimeUnchanged, sha, sourceState, validators, workspaceUnchanged } from './platform.mjs';

export async function readPlan(path, checkOwner = true, limit = 32768) {
  const bytes = await readBoundedBytes(path, limit, checkOwner ? privateRecord : undefined);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: checkOwner }).decode(bytes);
}

const failure = (code, message) => ({ ok: false, code, message });

export async function handleWorkflow({ verified, worker, config, request, options, approval, runId }) {
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
    return failure('authority_changed', 'The workspace binding or runtime changed.');
  }
  const workspaceHash = sha(config.workspace_identity);
  const planRoot = join(config.state, 'workflow-plans');
  const plans = join(planRoot, workspaceHash);
  request.workspace_sha256 = workspaceHash;
  const runs = join(config.state, 'workflow-runs');
  if (request.tool === 'kujo_workflow_history') {
    try { await privateDirectory(runs); } catch (cause) {
      if (cause.code === 'ENOENT') return { ok: true, items: [], next_before: null };
      return failure('workflow_unavailable', 'The private workflow history directory could not be verified.');
    }
    const ids = [];
    for await (const entry of await opendir(runs)) {
      if (entry.isDirectory() && /^[0-9]{13}-[0-9a-f-]{36}$/.test(entry.name)) {
        if (ids.length === 1100) return failure('workflow_capacity', 'Archive older terminal evidence.');
        ids.push(entry.name);
      }
    }
    request.run_ids = ids.sort().reverse().filter(id => !request.input.before || id < request.input.before);
    request.run_root = runs;
    return worker(verified.path, 'workflow-history.kujo', request, options);
  }
  if (request.tool === 'kujo_workflow_status') {
    try {
      await privateDirectory(runs);
      request.run_directory = await privateDirectory(join(runs, request.input.run_id));
    } catch {
      return failure('workflow_unavailable', 'No accessible record for that run.');
    }
    request.verify_artifacts = true;
    return worker(verified.path, 'workflow-status.kujo', request, options);
  }

  try {
    await privateDirectory(planRoot);
    await privateDirectory(plans);
    request.plan = await readPlan(join(plans, request.input.workflow_id + '.json'));
  } catch {
    return failure('workflow_unavailable', 'Use the operator binding command to provision the requested workflow.');
  }
  if (await sourceState('dispatch', validators.dispatch, true) !== 'present') {
    return failure('dependency_unavailable', 'Install the pinned Dispatch source with operator setup.');
  }
  const pin = lock.sources.dispatch;
  options.moduleRoot = artifactDirectory(pin);
  options.validator = 'dispatch';
  options.revision = pin.revision;
  if (request.tool === 'kujo_workflow_inspect') {
    return worker(verified.path, 'workflow.kujo', request, options);
  }
  if (!approval) return failure('approval_required', 'OpenClaw must approve this exact call.');
  if (workspaceHash !== request.input.workspace_sha256 || sha(request.plan) !== request.input.plan_sha256) {
    return failure('workflow_plan_changed', 'Inspect the current plan and request approval again.');
  }
  if (request.input.replay_of) {
    let prior;
    try {
      const previous = request.input.replay_of;
      await privateDirectory(runs);
      const directory = await privateDirectory(join(runs, previous));
      prior = await worker(verified.path, 'workflow-status.kujo', {
        input: { run_id: previous }, context: request.context, run_directory: directory, workspace_sha256: workspaceHash, verify_artifacts: true,
      }, { signal: options.signal, authorize: options.authorize });
    } catch {
      return failure('workflow_replay_unavailable', 'The previous run is unavailable.');
    }
    if (!prior.ok || !prior.completion_confirmed ||
        prior.evidence.workflow_id !== request.input.workflow_id ||
        prior.evidence.plan_sha256 !== request.input.plan_sha256) {
      return failure('workflow_replay_unavailable', 'Recheck requires a completed matching plan from this session.');
    }
  }
  await privateDirectory(runs);
  let count = 0;
  for await (const entry of await opendir(runs)) {
    if (entry.isDirectory() && ++count >= 1024) return failure('workflow_capacity', 'Archive terminal workflow evidence before starting a new run.');
  }
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
    return failure('authority_changed', 'The workspace binding or runtime changed.');
  }
  options.authorize();
  const runRoot = await privateDirectory(await realpath(runs));
  const runDirectory = join(runRoot, runId);
  await mkdir(runDirectory, { mode: 0o700 });
  Object.assign(request, { approval, run_id: runId, run_directory: runDirectory, repository: config.repository });
  options.workflowWrite = true;
  const result = await worker(verified.path, 'workflow.kujo', request, options);
  return { ...result, run_id: runId };
}
