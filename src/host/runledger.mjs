import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  artifactDirectory, lock, privateDirectory, runtimeUnchanged, sha, sourceState, validators, workspaceUnchanged,
} from './platform.mjs';

const entryName = /^oc-[0-9]{13}-[0-9a-f]{20}\.(?:json|lock)$/;
const capacity = 1024;

async function optionalDirectory(path, create) {
  try {
    return await privateDirectory(path, create);
  } catch (error) {
    if (error.code === 'ENOENT' && !create) return null;
    throw error;
  }
}

async function verifyDirectory(path, maxBytes) {
  if (!await optionalDirectory(path, false)) return 0;
  let count = 0;
  for await (const entry of await opendir(path)) {
    if (++count > capacity + 8) throw new Error('Ledger exceeds local capacity');
    if (!entry.name.endsWith('.json') && !entry.name.endsWith('.lock')) continue;
    if (!entryName.test(entry.name)) throw new Error('Unexpected ledger name');
    const file = await lstat(join(path, entry.name)).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (file && (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || file.size > maxBytes)) {
      throw new Error('Unexpected ledger entry');
    }
  }
  return count;
}

export async function handleRunLedger({ verified, worker, config, request, options, approval }) {
  const { tool, context } = request;
  const writing = tool !== 'kujo_runledger_report';
  if (writing && (typeof approval !== 'string' || !/^[0-9a-f]{64}$/.test(approval))) {
    return { ok: false, code: 'approval_required' };
  }
  if (await sourceState('runledger', validators.runledger, true) !== 'present') {
    return { ok: false, code: 'dependency_unavailable', message: 'Run operator setup with --validators.' };
  }
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
    return { ok: false, code: 'authority_changed' };
  }
  options.authorize();
  const root = join(config.state, 'runledger');
  const ledger = join(root, sha(JSON.stringify([config.workspace_identity, context.agent, context.session])));
  const start = tool === 'kujo_runledger_start';
  if (writing && !start && !/^oc-[0-9]{13}-[0-9a-f]{20}$/.test(request.input.run_id ?? '')) {
    return { ok: false, code: 'invalid_run_id' };
  }
  try {
    if (await optionalDirectory(root, start)) await optionalDirectory(ledger, start);
    const count = await verifyDirectory(join(ledger, 'runs'), 16384);
    await verifyDirectory(join(ledger, 'locks'), 2048);
    if (start && count >= capacity - 1) return { ok: false, code: 'evidence_capacity' };
    if (start) {
      await privateDirectory(join(ledger, 'runs'), true);
      await privateDirectory(join(ledger, 'locks'), true);
    }
  } catch {
    return { ok: false, code: 'runledger_storage_denied' };
  }
  const pin = lock.sources.runledger;
  const runId = start ? `oc-${Date.now()}-${approval.slice(0, 20)}` : request.input.run_id;
  const result = await worker(verified.path, 'runledger.kujo', {
    tool, input: request.input, context, ledger, run_id: runId, approval,
  }, {
    ...options, moduleRoot: artifactDirectory(pin), validator: 'runledger', revision: pin.revision,
    ledgerWrite: writing ? (start ? 'start' : 'finish') : false, settleOnAbort: writing,
  });
  return runId ? { ...result, run_id: runId } : result;
}
