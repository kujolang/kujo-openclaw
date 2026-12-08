import { createHash } from 'node:crypto';

const expiresAfter = 30000;
export const approvalClock = () => performance.now();

function identity(tool, callId, ctx, input) {
  const facts = [ctx.agentId, ctx.sessionKey, ctx.sessionId, ctx.runId, callId, tool];
  if (facts.some(value => typeof value !== 'string' || !value || value.length > 512)) return null;
  return createHash('sha256').update(JSON.stringify([facts, Object.keys(input).sort().map(key => [key, input[key]])])).digest('hex');
}

export function workflowApprovals(agents, validate, now = approvalClock, operation = {
  name: 'kujo_workflow_run',
  title: 'Run local Kujo verification workflow',
  describe: input => `Run operator-bound workflow ${input.workflow_id}. Plan SHA-256 ${input.plan_sha256}, checkout SHA-256 ${input.workspace_sha256}.${input.replay_of ? ` Recheck of run ${input.replay_of}.` : ''} Reads local artifacts and writes local evidence.`,
}) {
  const entries = new Map();
  let closed = false;

  function remove(id, entry) {
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    entry.signal?.removeEventListener('abort', entry.abort);
  }

  function request(event, ctx) {
    if (event.toolName !== operation.name) return;
    const input = event.params;
    if (closed || !agents.has(ctx.agentId) || !validate(input) || ctx.abortSignal?.aborted ||
        (ctx.trigger && ctx.trigger !== 'user')) {
      return { block: true, blockReason: 'An allowed agent and active user invocation are required.' };
    }
    const id = identity(event.toolName, ctx.toolCallId, ctx, input);
    if (!id) return { block: true, blockReason: 'OpenClaw did not provide current run and tool identity.' };
    for (const [key, entry] of entries) if (entry.expires <= now()) remove(key, entry);
    if (entries.has(id) || entries.size >= 64) return { block: true, blockReason: 'Approval is already pending or capacity is exhausted.' };
    const pending = { expires: now() + 65000, authorized: false, signal: ctx.abortSignal,
      abort: () => remove(id, pending) };
    entries.set(id, pending);
    pending.signal?.addEventListener('abort', pending.abort, { once: true });
    return {
      requireApproval: {
        title: operation.title,
        description: operation.describe(input),
        allowedDecisions: ['allow-once', 'deny'],
        timeoutMs: 60000,
        onResolution(decision) {
          if (entries.get(id) !== pending || pending.authorized) return;
          if (decision !== 'allow-once' || pending.signal?.aborted || pending.expires <= now()) {
            remove(id, pending);
            return;
          }
          pending.authorized = true;
          pending.expires = now() + expiresAfter;
        },
      },
    };
  }

  function consume(tool, callId, ctx, input) {
    const id = identity(tool, callId, ctx, input);
    const entry = entries.get(id);
    if (!entry) return null;
    if (entry.signal?.aborted || entry.expires <= now()) {
      remove(id, entry);
      return null;
    }
    if (!entry.authorized) return null;
    remove(id, entry);
    return id;
  }

  return { request, consume, clear() {
    closed = true;
    for (const [id, entry] of entries) remove(id, entry);
  } };
}
