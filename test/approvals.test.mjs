import test from 'node:test';
import assert from 'node:assert/strict';
import { workflowApprovals } from '../src/host/approvals.mjs';

const name = 'kujo_workflow_run';
const ctx = { agentId: 'main', runId: 'test-turn', sessionKey: 'agent:main:main', sessionId: 'fixture-session', toolCallId: 'tool-call' };
const input = { workflow_id: 'workflow', plan_sha256: 'a'.repeat(64), workspace_sha256: 'c'.repeat(64) };
const event = { toolName: name, params: input };
const gate = clock => workflowApprovals(new Set(['main']), params => params?.workflow_id === 'workflow', clock);

test('native approval is exact and single-use', () => {
  const approval = gate();
  assert.equal(approval.consume(name, ctx.toolCallId, ctx, input), null);
  const request = approval.request(event, ctx);
  assert.deepEqual(request.requireApproval.allowedDecisions, ['allow-once', 'deny']);
  assert.equal(approval.request(event, ctx).block, true);
  request.requireApproval.onResolution('allow-once');
  assert.equal(approval.consume(name, ctx.toolCallId, { ...ctx, runId: 'other' }, input), null);
  assert.equal(approval.consume(name, ctx.toolCallId, { ...ctx, sessionKey: 'other' }, input), null);
  assert.equal(approval.consume(name, ctx.toolCallId, { ...ctx, sessionId: 'other' }, input), null);
  assert.equal(approval.consume(name, ctx.toolCallId, ctx, { ...input, plan_sha256: 'b'.repeat(64) }), null);
  assert.match(approval.consume(name, ctx.toolCallId, ctx, input), /^[a-f0-9]{64}$/);
  assert.equal(approval.consume(name, ctx.toolCallId, ctx, input), null);
});

test('denials, expiry, missing identity, forged grants and aborts fail closed', () => {
  let now = 0;
  const approval = gate(() => now);
  assert.equal(approval.request(event, { ...ctx, trigger: 'cron' }).block, true);
  assert.equal(approval.request(event, { ...ctx, runId: undefined }).block, true);
  approval.request(event, ctx).requireApproval.onResolution('allow-always');
  assert.equal(approval.consume(name, ctx.toolCallId, ctx, input), null);
  approval.request(event, ctx).requireApproval.onResolution('deny');
  assert.equal(approval.consume(name, ctx.toolCallId, ctx, input), null);
  approval.request(event, ctx).requireApproval.onResolution('allow-once');
  now = 30001;
  assert.equal(approval.consume(name, ctx.toolCallId, ctx, input), null);
  const controller = new AbortController();
  const pending = approval.request(event, { ...ctx, abortSignal: controller.signal });
  controller.abort();
  pending.requireApproval.onResolution('allow-once');
  assert.equal(approval.consume(name, ctx.toolCallId, ctx, input), null);
});

test('completed and expired grants detach from the host turn signal', () => {
  let now = 0;
  const approval = gate(() => now);
  const turn = new AbortController();
  const original = { ...ctx, abortSignal: turn.signal };
  const listeners = new Set();
  const tracked = {
    get aborted() { return turn.signal.aborted; },
    addEventListener(type, fn, options) {
      listeners.add(fn);
      turn.signal.addEventListener(type, fn, options);
    },
    removeEventListener(type, fn) {
      listeners.delete(fn);
      turn.signal.removeEventListener(type, fn);
    },
  };
  const context = { ...original, abortSignal: tracked };
  approval.request(event, context).requireApproval.onResolution('allow-once');
  assert.equal(listeners.size, 1);
  assert.match(approval.consume(name, ctx.toolCallId, context, input), /^[a-f0-9]{64}$/);
  assert.equal(listeners.size, 0);
  approval.request(event, context).requireApproval.onResolution('deny');
  assert.equal(listeners.size, 0);
  approval.request(event, context).requireApproval.onResolution('allow-once');
  now = 30001;
  assert.equal(approval.consume(name, ctx.toolCallId, context, input), null);
  assert.equal(listeners.size, 0);
  const pending = approval.request(event, context);
  approval.clear();
  pending.requireApproval.onResolution('allow-once');
  assert.equal(approval.consume(name, ctx.toolCallId, context, input), null);
  assert.equal(listeners.size, 0);
  assert.equal(approval.request(event, context).block, true);
});
