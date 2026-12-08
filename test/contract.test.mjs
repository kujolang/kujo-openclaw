import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import plugin from '../index.mjs';

const manifest = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url)));
const matrix = JSON.parse(await readFile(new URL('../manifests/capabilities.json', import.meta.url)));
const config = { reviewAgents: ['allowed'] };
const direct = { agentId: 'allowed', sandboxed: false, sessionId: 'fixture', assertInvocationCurrent() {} };
function registration(pluginConfig = config) {
  const tools = new Map();
  const hooks = new Map();
  plugin.register({
    pluginConfig,
    registerTool(factory, opts) { tools.set(opts.name, { factory, opts }); },
    on(name, fn) { hooks.set(name, fn); },
  });
  return { tools, hooks };
}

test('native manifest agrees with runtime registration and optional authorities', () => {
  const { tools, hooks } = registration();
  assert.deepEqual([...tools.keys()].sort(), [...manifest.contracts.tools].sort());
  assert.deepEqual([...hooks.keys()], ['before_tool_call', 'gateway_stop']);
  for (const { factory } of tools.values()) assert.equal(factory.contextVersion, 2);
  assert.equal(tools.get('kujo_discover').opts.optional, false);
  assert.equal(tools.get('kujo_dispatch_validate').opts.optional, true);
  assert.equal(tools.get('kujo_patchbrief').opts.workspaceAccess, 'execute');
});

test('Grok and Hermes inventory covers unique IDs and each declared projection maps to a real tool', () => {
  assert.equal(new Set(matrix.map(row => row.id)).size, matrix.length);
  assert.equal(matrix.filter(row => row.hermes).length, 51);
  assert.equal(matrix.filter(row => row.kind === 'ability').length, 82);
  for (const row of matrix.filter(row => row.integration !== 'catalog')) {
    assert.ok(manifest.contracts.tools.includes(row.tool), row.id);
  }
  for (const name of ['kujo_spec_validate', 'kujo_dispatch_validate']) {
    assert.equal(matrix.filter(row => row.tool === name).length, 1);
  }
});

test('canonical agent and team inventories have exact membership', () => {
  const agents = matrix.filter(row => row.kind === 'agent');
  const teams = matrix.filter(row => row.kind === 'team');
  assert.equal(agents.length, 85);
  assert.equal(teams.length, 4);
  assert.equal(new Set(teams.flatMap(team => team.members)).size, agents.length);
  for (const team of teams) {
    assert.deepEqual(team.members.toSorted(), agents.filter(row => row.package === team.category).map(row => row.id).sort());
  }
});

test('canonical factories expose inspectable package and setup contracts without native execution', () => {
  const factories = matrix.filter(row => row.kind === 'factory');
  assert.equal(factories.length, 5);
  for (const row of factories) {
    assert.equal(row.integration, 'catalog');
    assert.ok(row.package_version && row.manual_url && row.product_scripts.length);
    assert.equal(row.tool, undefined);
  }
});

test('review and evidence are unavailable by default or without live host authority', () => {
  const denied = registration({});
  assert.equal(denied.tools.get('kujo_patchbrief').factory.create(direct), null);
  const { tools } = registration();
  const create = tools.get('kujo_receipt').factory.create;
  for (const ctx of [
    { ...direct, agentId: 'other' }, { ...direct, sandboxed: true }, { ...direct, sandboxed: undefined },
    { ...direct, backgroundRun: {} }, { ...direct, sandbox: {} }, { ...direct, assertInvocationCurrent: undefined },
    { ...direct, inputProvenance: { kind: 'internal_system', sourceTool: 'cron_execution' } },
    { ...direct, inputProvenance: { kind: 'inter_session' } },
  ]) assert.equal(create(ctx), null);
  assert.ok(create(direct));
});

test('model-supplied paths, approvals, commands and prototype keys fail before admission', async () => {
  const { tools } = registration();
  const review = tools.get('kujo_patchbrief').factory.create(direct);
  for (const input of [{ path: '../../private' }, { approval: true }, { argv: ['git'] },
    JSON.parse('{"__proto__":{}}'), null, []]) {
    const result = await review.execute('id', input);
    assert.equal(result.isError, true);
    assert.equal(result.details.code, 'invalid_input');
  }
});

test('invalid pagination, oversized documents and traversal receipt IDs fail before admission', async () => {
  const { tools } = registration();
  for (const [name, input] of [
    ['kujo_discover', { kind: 'host' }], ['kujo_discover', { offset: -1 }], ['kujo_discover', { limit: 26 }],
    ['kujo_receipt', { invocation_id: '../audit/foo' }], ['kujo_spec_validate', { document: 'x'.repeat(24001) }],
    ['kujo_inspect', { id: 'a\0b' }],
  ]) assert.equal((await tools.get(name).factory.create(direct).execute('id', input)).details.code, 'invalid_input');
});

test('gateway shutdown rejects later calls', async () => {
  const { tools, hooks } = registration();
  hooks.get('gateway_stop')();
  assert.equal((await tools.get('kujo_doctor').factory.create({}).execute('id', {})).details.code, 'cancelled');
});

test('private state roots reject ambiguous module path-list separators', async () => {
  const { privateDirectory } = await import('../src/host/platform.mjs');
  await assert.rejects(privateDirectory('/not/a/module:path'), /path-list separators/);
});

test('compact discovery is the exact ordered searchable projection of the authoritative catalog', async () => {
  const index = JSON.parse(await readFile(new URL('../manifests/catalog-index.json', import.meta.url)));
  assert.deepEqual(index, matrix.map(({ id, title, kind, owner, integration, tool }) =>
    ({ id, title, kind, owner, integration, tool: tool ?? null })));
});

test('exact catalog layout binds every canonical ID and line to the manifest bytes', async () => {
  const raw = await readFile(new URL('../manifests/capabilities.json', import.meta.url), 'utf8');
  const layout = JSON.parse(await readFile(new URL('../manifests/catalog-layout.json', import.meta.url), 'utf8'));
  assert.equal(layout.sha256, createHash('sha256').update(raw).digest('hex'));
  const lines = raw.split('\n');
  assert.equal(Object.keys(layout.lines).length, matrix.length);
  for (const [index, row] of matrix.entries()) {
    assert.equal(layout.lines[row.id], index + 1);
    assert.deepEqual(JSON.parse(lines[index + 1].trim().replace(/,$/, '')), row);
  }
});
