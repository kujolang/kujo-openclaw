import { randomUUID } from 'node:crypto';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  artifactDirectory, lock, plugin, repositoryLayoutAllowed, runtimeUnchanged, safePath, sha, shipcheckLayoutAllowed, sourceEntries,
  sourceState, target, trustedGitDirectory, validators, verifyRuntime, version, workspaceConfig, workspaceUnchanged,
} from './platform.mjs';
import { createCatalogReader } from './catalog-cache.mjs';
import { handleScanProduct, isScanProduct } from './scan-products.mjs';
import { documentArtifactTool, handleDocumentArtifact } from './document-artifacts.mjs';
import { handleCasefile } from './casefile.mjs';
import { handleFactoryRun } from './factory-runs.mjs';
import { factoryReadAllowed, factoryRequest, localExport } from './factory-exports.mjs';
import { handleMcpScaffold } from './mcp-scaffold.mjs';
import { mcpProfileLayoutAllowed } from './mcp-profile.mjs';
import { formatWorkspaceSource, inspectSource } from './source-tools.mjs';
import { handleLensPage } from './lens-page.mjs';
import { validateLensFlow } from './lens.mjs';
import { readWatchdogHealth } from './watchdog-health.mjs';
import { handleService, serviceTool } from './opencode-services.mjs';
import { handleOpenCode } from './opencode.mjs';
import { handleRag } from './rag.mjs';
import { runProductDocument } from './product-documents.mjs';
import { handleKnowledge } from './knowledge.mjs';
import { handleRunLedger } from './runledger.mjs';
import { handleWorkcell, workcellProducts } from './workcell-runs.mjs';
import { handleWorkflow } from './workflows.mjs';
import { runWorker } from './worker.mjs';

export function repositoryContext(ctx) {
  return ctx.sandboxed === false && !ctx.sandbox && !ctx.backgroundRun &&
    !['internal_system', 'inter_session'].includes(ctx.inputProvenance?.kind) &&
    typeof ctx.assertInvocationCurrent === 'function';
}

async function evidenceCapacity(state) {
  for (const [dir, threshold] of [['receipts', 4096], ['audit', 8192]]) {
    let count = 0;
    for await (const entry of await opendir(join(state, dir))) {
      if (entry.name.endsWith('.json') && ++count >= threshold) return false;
    }
  }
  return true;
}

const agentExamples = ['hello_agent', 'tool_agent', 'approval_agent', 'retrieval_agent', 'handoff_agent', 'traced_agent', 'artifact_agent'];

const error = (code, message) => ({ ok: false, code, message });

async function boundWorkspace(ctx) {
  if (!ctx.workspaceDir || !repositoryContext(ctx)) return null;
  try {
    const identity = await trustedGitDirectory(ctx.workspaceDir);
    if (ctx.fsPolicy?.workspaceOnly && ctx.fsPolicy.root !== identity.root) return null;
    return await workspaceConfig(identity);
  } catch {
    return null;
  }
}

async function sourceStatus(ship, verify) {
  const sources = Object.entries(sourceEntries).filter(([name]) => ship || name !== 'shipcheck');
  return Object.fromEntries(await Promise.all(sources.map(async ([name, entry]) => [
    name, await sourceState(name, entry, verify),
  ])));
}

export function createBackend({ worker = runWorker, watchdogPort, services = {}, runtimeVerifier = verifyRuntime } = {}) {
  const catalog = createCatalogReader(plugin);
  let runtime;
  const active = new Set();
  let stopped = false;
  async function runtimeCheck() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cached = runtime !== undefined;
      const pending = runtime ??= Promise.resolve().then(runtimeVerifier);
      try {
        const checked = await pending;
        if (checked && await runtimeUnchanged(checked)) return checked;
      } catch (error) {
        if (runtime === pending) runtime = undefined;
        throw error;
      }
      if (runtime === pending) runtime = undefined;
      if (!cached) return null;
    }
    return null;
  }

  async function call(tool, input, ctx, signal, scoped, callId, approval) {
    if (stopped || signal?.aborted) return error('cancelled', 'The invocation ended before admission.');
    if (active.size >= 2) return error('busy', 'Two Kujo calls are active. Retry when one finishes.');
    const controller = new AbortController();
    active.add(controller);
    const cancellation = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let invocation;
    try {
      const verified = await runtimeCheck();
      if (!verified) return {
        ...error('runtime_unavailable', 'Use kujo-openclaw plan to identify the pinned runtime and platform.'),
        required_runtime: lock.runtime_version, target,
      };
      const config = scoped ? await boundWorkspace(ctx) : null;
      const options = { signal: cancellation };
      const request = { tool, input, plugin };

      if (tool === 'kujo_doctor') {
        const [integrity, available] = await Promise.all([
          config ? sourceStatus(config.ship, true) : {},
          Promise.all(Object.entries(validators).map(async ([id, entry]) => [id, await sourceState(id, entry)])),
        ]);
        request.runtime = { version: lock.runtime_version, target, workspace_bound: Boolean(config),
          source_integrity: integrity, validators: Object.fromEntries(available) };
        return await worker(verified.path, 'metadata.kujo', request, options);
      }
      if (tool === 'kujo_discover' || tool === 'kujo_inspect') {
        return await catalog.read(verified, request, options, worker);
      }

      if (tool === 'kujo_agents_smoke') {
        const id = 'agents-sdk';
        if (await sourceState(id, validators[id], true) !== 'present') {
          return error('dependency_unavailable', 'Run operator setup with --validators.');
        }
        if (!await runtimeUnchanged(verified)) return error('authority_changed', 'The runtime changed.');
        const pin = lock.sources[id];
        const examples = await worker(verified.path, null, {}, {
          ...options, moduleRoot: artifactDirectory(pin), validator: id, revision: pin.revision,
          canonicalEntry: validators[id], allowClock: true, timeout: 25000,
        });
        for (const name of agentExamples) {
          const expected = name === 'approval_agent' ? 'failed' : 'completed';
          if (examples[name]?.ok !== true || examples[name].requires_network !== false || examples[name].status !== expected) {
            return error(examples.code ?? 'agents_smoke_failed', 'The offline Agents SDK fixtures did not confirm their expected outcomes.');
          }
        }
        return { ok: true, examples: Object.fromEntries(agentExamples.map(name => [name, examples[name]])),
          source_revision: pin.revision, provider_requests: 0, fixture_only: true };
      }

      if (tool === 'kujo_handoff_prepare') {
        if (typeof ctx.agentId !== 'string' || !ctx.agentId || !ctx.sessionId) {
          return error('identity_unavailable', 'An active OpenClaw agent session is required.');
        }
        if (await sourceState('dispatch', validators.dispatch, true) !== 'present') {
          return error('dependency_unavailable', 'Install the pinned Dispatch source with operator setup.');
        }
        const pin = lock.sources.dispatch;
        return await worker(verified.path, 'handoff.kujo', { ...request, source_agent: ctx.agentId }, {
          ...options, moduleRoot: artifactDirectory(pin), validator: 'dispatch', revision: pin.revision, allowClock: true,
        });
      }

      if (tool === 'kujo_source_inspect') {
        if (!await runtimeUnchanged(verified)) return error('authority_changed', 'The runtime changed.');
        return await inspectSource(verified.path, input, cancellation);
      }
      if (tool === 'kujo_lens_flow_validate') {
        if (!await runtimeUnchanged(verified)) return error('authority_changed', 'The runtime changed.');
        return await validateLensFlow(verified.path, input.document, cancellation);
      }

      const document = { kujo_kennel_validate: 'kennel', kujo_howl_validate: 'howl', kujo_howl_render: 'howl',
        kujo_concord_scan: 'concord', kujo_foreman_judge: 'foreman', kujo_fence_check: 'fence', kujo_tribunal_validate: 'tribunal',
        kujo_packwrite_validate: 'packwrite', kujo_packwrite_summary: 'packwrite' }[tool];
      if (document) {
        if (!await runtimeUnchanged(verified)) return error('authority_changed', 'The runtime changed.');
        return await runProductDocument({ name: document, tool, input, worker, verified, options });
      }

      const validator = { kujo_spec_validate: 'spec', kujo_dispatch_validate: 'dispatch', kujo_eval_inline: 'eval', kujo_workcell_inspect: 'workcell', kujo_redact_inline: 'redact', kujo_mcp_validate: 'mcp',
        kujo_dossier_validate: 'dossier', kujo_versionseal_validate: 'versionseal' }[tool];
      if (validator) {
        if (await sourceState(validator, validators[validator], true) !== 'present') {
          return error('validator_unavailable', 'Install pinned validators with the operator setup command.');
        }
        const pin = lock.sources[validator];
        const moduleRoot = artifactDirectory(pin);
        const entry = validator === 'redact' ? 'redact-inline.kujo' : validator + '.kujo';
        return await worker(verified.path, entry, { ...request, dependency: moduleRoot }, {
          ...options, moduleRoot, validator, revision: pin.revision,
        });
      }

      if (!config || !ctx.sessionId) return error('workspace_denied', 'This call needs an allowed agent, an active session and the operator-bound local checkout.');
      const authorize = () => {
        cancellation.throwIfAborted();
        ctx.assertInvocationCurrent();
      };
      options.authorize = authorize;
      request.config = config;
      request.context = Object.fromEntries(Object.entries({
        agent: ctx.agentId, session: ctx.sessionId, run: ctx.runId, tool_call: callId,
      }).filter(([, value]) => typeof value === 'string' && value.length <= 512 && value.length > 0)
        .map(([key, value]) => [key, sha(value)]));
      if (!request.context.session || !request.context.agent) return error('identity_unavailable', 'Host identity is unavailable.');
      if (serviceTool(tool)) return await handleService({ tool, input, services, options, approval, config, verified, worker, context: request.context, version });
      if (tool === 'kujo_source_format') {
        return await formatWorkspaceSource({ config, input, options, approval, verified });
      }
      if (tool.startsWith('kujo_starter_') || tool === 'kujo_source_preview') {
        return await handleOpenCode({ config, request, options, approval, verified });
      }
      if (tool.startsWith('kujo_knowledge_')) {
        return await handleKnowledge({ config, request, options, approval, verified, services });
      }
      if (tool.startsWith('kujo_rag_')) {
        return await handleRag({ worker, verified, config, request, options, approval });
      }
      if (tool === 'kujo_foreman_plan' || tool === 'kujo_foreman_change') {
        if (await sourceState('foreman', validators.foreman, true) !== 'present') {
          return error('dependency_unavailable', 'Run operator setup with --validators.');
        }
        if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
          return error('authority_changed', 'The checkout or runtime changed.');
        }
        const pin = lock.sources.foreman;
        if (tool === 'kujo_foreman_change') {
          if (!await repositoryLayoutAllowed(config.repository)) {
            return error('checkout_layout_denied', 'A standalone Git checkout is required.');
          }
          return worker(verified.path, 'foreman-change.kujo', {
            input, config, pack: { path: safePath, git: '/usr/bin/git' },
          }, {
            ...options, moduleRoot: artifactDirectory(pin), validator: 'foreman', revision: pin.revision,
            gitHome: join(config.state, 'home'), allowClock: true,
          });
        }
        return worker(verified.path, 'foreman.kujo', { tool, root: config.repository }, {
          ...options, moduleRoot: artifactDirectory(pin), validator: 'foreman', revision: pin.revision,
        });
      }
      if (tool === 'kujo_watchdog_health') {
        if (!Number.isInteger(watchdogPort) || watchdogPort < 1 || watchdogPort > 65535) {
          return error('watchdog_unconfigured', 'Set the local Watchdog port in plugin configuration.');
        }
        authorize();
        const body = await readWatchdogHealth(watchdogPort, cancellation);
        if (body === null) return error('watchdog_unavailable', 'The configured Watchdog health endpoint did not return a bounded response.');
        return worker(verified.path, 'watchdog-health.kujo', { body }, options);
      }
      if (tool === 'kujo_dossier_report') {
        if (await sourceState('dossier', 'src/storage.kujo', true) !== 'present') {
          return error('dependency_unavailable', 'Run operator setup with --validators.');
        }
        if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
          return error('authority_changed', 'The checkout or runtime changed.');
        }
        authorize();
        const state = join(config.repository, '.dossier');
        const root = await lstat(state).catch(() => null);
        if (!root?.isDirectory()) return error('dossier_state_unavailable', 'A regular Dossier state directory is required.');
        const records = join(state, 'records');
        const directory = await lstat(records).catch(() => null);
        if (directory) {
          if (!directory.isDirectory()) return error('dossier_state_unavailable', 'A regular records directory is required.');
          let visited = 0;
          for await (const entry of await opendir(records)) {
            cancellation.throwIfAborted();
            if (++visited > 2048) return error('dossier_capacity', 'Use a bounded Dossier records directory.');
            if (!entry.name.endsWith('.json')) continue;
            const leaf = await lstat(join(records, entry.name)).catch(() => null);
            if (leaf && (!leaf.isFile() || leaf.nlink !== 1 || leaf.size > 1048576)) {
              return error('dossier_state_unavailable', 'Records must be bounded regular files without links.');
            }
          }
        }
        const pin = lock.sources.dossier;
        return await worker(verified.path, 'dossier-report.kujo', { state, limit: input.limit ?? 50 }, {
          ...options, moduleRoot: artifactDirectory(pin), validator: 'dossier', revision: pin.revision,
        });
      }
      if (tool === 'kujo_mcp_repository_profile') {
        if (await sourceState('mcp', validators.mcp, true) !== 'present') {
          return error('dependency_unavailable', 'Run operator setup with --validators.');
        }
        if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
          return error('authority_changed', 'The checkout or runtime changed.');
        }
        const allowed = await mcpProfileLayoutAllowed(config.repository, cancellation);
        cancellation.throwIfAborted();
        if (!allowed) return error('mcp_profile_layout_denied', 'Use a bounded checkout with a regular package.json.');
        if (!await workspaceUnchanged(config)) return error('authority_changed', 'The checkout changed.');
        const pin = lock.sources.mcp;
        return await worker(verified.path, 'mcp-profile.kujo', { repository: config.repository }, {
          ...options, moduleRoot: artifactDirectory(pin), validator: 'mcp', revision: pin.revision,
        });
      }
      if (tool === 'kujo_factory_verify_export') {
        let bound;
        try { bound = await factoryRequest(config, input); }
        catch { return error('factory_export_unavailable', 'Ask the operator to bind the local export and reviewed manifest digest.'); }
        if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
          return error('authority_changed', 'The workspace binding or runtime changed.');
        }
        const current = await localExport(bound.export_root);
        if (current.export_root !== bound.export_root || current.identity !== bound.identity ||
            !await factoryReadAllowed(config, ctx.fsPolicy, current.export_root)) {
          return error('factory_export_denied', 'The export is outside this session’s read policy or its local identity changed.');
        }
        return await worker(verified.path, 'factory-export.kujo', bound, options);
      }
      if (['kujo_factory_plan', 'kujo_factory_run', 'kujo_factory_receipt'].includes(tool)) {
        return await handleFactoryRun({ config, request, options, approval, runId: `${Date.now()}-${randomUUID()}` });
      }
      if (tool.startsWith('kujo_workcell_') || Object.hasOwn(workcellProducts, tool) || ['kujo_source_execute', 'kujo_runtime_source_run', 'kujo_source_workcell_plan'].includes(tool)) {
        return await handleWorkcell({
          config, request, verified, worker, options, approval, runId: `${Date.now()}-${randomUUID()}`,
        });
      }
      if (tool === 'kujo_lens_page_check') {
        return await handleLensPage({ config, request, services, options, approval, verified, runId: `${Date.now()}-${randomUUID()}` });
      }
      if (documentArtifactTool(tool)) {
        return await handleDocumentArtifact({ config, request, options, approval, verified, worker, runId: `${Date.now()}-${randomUUID()}` });
      }
      if (isScanProduct(tool)) {
        return await handleScanProduct({ request, config, verified, options, approval, runId: `${Date.now()}-${randomUUID()}` });
      }
      if (tool.startsWith('kujo_mcp_scaffold_')) {
        return await handleMcpScaffold({ request, config, verified, worker, options, approval });
      }
      if (tool.startsWith('kujo_casefile_')) {
        return await handleCasefile({ config, request, verified, options, approval, runId: `${Date.now()}-${randomUUID()}` });
      }
      if (tool.startsWith('kujo_runledger_')) {
        return await handleRunLedger({ verified, worker, config, request, options, approval });
      }
      if (tool.startsWith('kujo_workflow_')) {
        const runId = `${Date.now()}-${randomUUID()}`;
        return await handleWorkflow({ verified, worker, config, request, options, approval, runId });
      }
      if (tool === 'kujo_receipt') {
        if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return error('authority_changed', 'Reconfirm the checkout and Kujo executable.');
        return await worker(verified.path, 'receipt.kujo', request, options);
      }

      if (!await repositoryLayoutAllowed(config.repository)) {
        return error('checkout_layout_denied', 'Use a standalone Git checkout without submodules, alternates or linked worktrees.');
      }
      if (!await evidenceCapacity(config.state)) return error('evidence_capacity', 'The local evidence directory is full. Ask the operator to archive older evidence.');
      const ship = tool === 'kujo_shipcheck';
      if (ship && !config.ship) return error('shipcheck_disabled', 'An operator must enable the optional ShipCheck source.');
      if (ship && !await shipcheckLayoutAllowed(config.repository)) {
        return error('shipcheck_layout_denied', 'ShipCheck requires bounded regular metadata files and local scan directories.');
      }
      const sources = await sourceStatus(ship, true);
      if (Object.values(sources).some(state => state !== 'present')) {
        return error('dependency_unavailable', 'Use kujo_doctor and the operator setup plan to check pinned dependencies.');
      }
      const pack = { repository: config.repository, kujo: verified.path, git: '/usr/bin/git',
        path: safePath, home: join(config.state, 'home'), revisions: { ability: lock.sources.ability.revision } };
      for (const name of Object.keys(sources).filter(name => name !== 'ability')) {
        pack[name] = artifactDirectory(lock.sources[name]);
        pack.revisions[name] = lock.sources[name].revision;
        pack.revisions[`${name}.kujo`] = lock.sources[name].revision;
      }
      if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
        return error('authority_changed', 'The checkout or executable changed. Reconfirm operator setup.');
      }
      invocation = `${Date.now()}-${randomUUID()}`;
      const abilities = {
        kujo_changebucket: 'kujo.changebucket.changes.measure',
        kujo_patchbrief: 'kujo.patchbrief.changes.summarize',
        kujo_shipcheck: 'kujo.shipcheck.repository.scan',
      };
      Object.assign(request, { invocation_id: invocation, pack, ability: abilities[tool] });
      options.moduleRoot = artifactDirectory(lock.sources.ability);
      options.settleOnAbort = true;
      const result = await worker(verified.path, 'review.kujo', request, options);
      return { ...result, invocation_id: invocation };
    } catch {
      return {
        ...error(cancellation.aborted ? 'cancelled' : 'admission_failed',
          'Kujo could not confirm admission or completion. Check the receipt before retrying.'),
        ...(invocation ? { invocation_id: invocation } : {}),
      };
    } finally {
      active.delete(controller);
    }
  }
  return {
    call,
    stop() {
      stopped = true;
      catalog.clear();
      for (const controller of active) controller.abort();
    },
  };
}
