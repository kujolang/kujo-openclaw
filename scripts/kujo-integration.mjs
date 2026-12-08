import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

const dir = await mkdtemp(join(await realpath(process.env.KUJO_OPENCLAW_TEST_TMP ?? tmpdir()), 'kujo-runtime-test-'));
process.env.KUJO_OPENCLAW_STATE = join(dir, 'state');
const { createBackend } = await import('../src/host/backend.mjs');
const { artifactDirectory, lock, plugin, verifyRuntime } = await import('../src/host/platform.mjs');
const workspace = join(dir, 'checkout');
const filename = join(workspace, 'fixture.txt');
const auth = { agentId: 'main', sessionId: 'fixture-session', runId: 'fixture-run',
  workspaceDir: workspace, sandboxed: false, assertInvocationCurrent() {} };
const call = (backend, name, args = {}, ctx = auth, signal) => backend.call(name, args, ctx, signal, true, 'fixture-call');
const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['bin/kujo-openclaw.mjs', ...args], { encoding: 'utf8' }));
const git = (...args) => execFileSync('/usr/bin/git', ['-C', workspace, ...args], { stdio: 'ignore' });
const sha = value => createHash('sha256').update(value).digest('hex');
let setup;
let backend;

before(async () => {
  await mkdir(workspace, { mode: 0o700 });
  git('init', '-q');
  await writeFile(filename, 'initial\n');
  git('add', 'fixture.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture');
  await writeFile(filename, 'PRIVATE_FIXTURE_VALUE\n');
  setup = cli('setup', '--workspace', workspace, '--ship', '--validators');
  backend = createBackend();
});

after(() => rm(dir, { recursive: true, force: true }));

test('checksum-pinned runtime, validators and review sources are ready', async () => {
  const info = await call(backend, 'kujo_doctor');
  assert.equal(info.runtime.workspace_bound, true);
  assert.equal(info.runtime.version, lock.runtime_version);
  assert.deepEqual(Object.values(info.runtime.source_integrity), Array(4).fill('present'));
  assert.deepEqual(Object.values(info.runtime.validators), Array(Object.keys(info.runtime.validators).length).fill('present'));
  assert.equal(cli('plan', '--ship', '--validators').downloadBytes, 0);
});

test('discovers canonical teams and returns exact factory metadata', async () => {
  const page = await call(backend, 'kujo_discover', { kind: 'team', limit: 2 });
  assert.equal(page.total, 4);
  assert.equal(page.items.length, 2);
  assert.equal(page.next_offset, 2);
  const inspect = await call(backend, 'kujo_inspect', { id: 'software-factory' });
  assert.equal(inspect.capability.integration, 'catalog');
  assert.match(inspect.capability.manual_url, /kujolang\/software-factory/);
});

test('catalog fast paths preserve pagination and use canonical JSON when the layout drifts', async () => {
  const lastPage = await call(backend, 'kujo_discover', { offset: 10000 });
  assert.equal(lastPage.ok, true);
  assert.deepEqual(lastPage.items, []);
  assert.equal(lastPage.next_offset, null);
  assert.equal((await call(backend, 'kujo_discover', { offset: lastPage.total - 1 })).items.length, 1);
  const { runWorker } = await import('../src/host/worker.mjs');
  const runtime = await verifyRuntime();
  const root = join(dir, 'catalog-fixture');
  const manifests = join(root, 'manifests');
  await mkdir(manifests, { recursive: true });
  const layout = await readFile(join(plugin, 'manifests', 'catalog-layout.json'));
  await writeFile(join(manifests, 'catalog-layout.json'), layout);
  const canonical = join(manifests, 'capabilities.json');
  const capability = { id: 'software-factory', title: 'Edited catalog fixture', kind: 'factory' };
  const inspect = id => runWorker(runtime.path, 'metadata.kujo', {
    plugin: root, tool: 'kujo_inspect', input: { id },
  });
  await writeFile(canonical, JSON.stringify([capability], null, 2));
  assert.deepEqual(await inspect(capability.id), { ok: true, capability });
  assert.equal((await inspect('missing')).code, 'capability_unknown');
  await writeFile(canonical, '[{"id":"software-factory"},');
  assert.equal((await inspect(capability.id)).code, 'worker_failed');
});

test('validates bounded inline Spec and Dispatch inputs without running checks', async () => {
  const document = JSON.stringify({ name: 'Fix', goal: 'Check', status: 'PRIVATE_FIXTURE_VALUE' });
  const invalid = await call(backend, 'kujo_spec_validate', { document });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.checks_executed, false);
  assert.equal(invalid.document_sha256, sha(document));
  assert.doesNotMatch(JSON.stringify(invalid), /PRIVATE_FIXTURE_VALUE/);
  const valid = await call(backend, 'kujo_spec_validate', { document: '{"name":"A","goal":"B"}' });
  assert.equal(valid.valid, true);
  const workflow = JSON.stringify({
    id: 'validation-fixture', name: 'Validation fixture', input_schema: { type: 'dict' },
    tools: ['documentation_query'],
    steps: [{ id: 'docs', name: 'Retrieve documentation', type: 'tool', tool_name: 'documentation_query',
      input_from: ['input'], output_key: 'documentation' }],
  });
  const qualified = await call(backend, 'kujo_dispatch_validate', { document: workflow });
  assert.equal(qualified.valid, true, JSON.stringify(qualified));
  assert.equal(qualified.checks_executed, false);
  const dispatch = await call(backend, 'kujo_dispatch_validate', { document: '{}' });
  assert.equal(dispatch.valid, false);
  assert.equal(dispatch.phase, 'structure');
  assert.equal((await call(backend, 'kujo_dispatch_validate', { document: '{bad' })).code, 'invalid_json_document');
});

test('review receipts carry real identities, redacted output and tamper checks', async () => {
  for (const [name, id] of [
    ['kujo_patchbrief', 'kujo.patchbrief.changes.summarize'],
    ['kujo_changebucket', 'kujo.changebucket.changes.measure'],
    ['kujo_shipcheck', 'kujo.shipcheck.repository.scan'],
  ]) {
    const result = await call(backend, name);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.evidence.ability_id, id);
    assert.equal(result.evidence.policy, 'allow');
    assert.equal(result.evidence.context.session, sha(auth.sessionId));
    const evidencePath = join(setup.receipts, result.invocation_id + '.json');
    const bytes = await readFile(evidencePath, 'utf8');
    assert.doesNotMatch(bytes, /PRIVATE_FIXTURE_VALUE|fixture\.txt|fixture-session/);
    const envelope = JSON.parse(bytes);
    assert.equal(result.sha256, sha(envelope.body));
    const audited = join(setup.receipts, '..', 'audit');
    assert.ok((await readdir(audited)).includes(result.invocation_id + '-completed.json'));
    const args = { invocation_id: result.invocation_id };
    assert.equal((await call(backend, 'kujo_receipt', args)).sha256, result.sha256);
    assert.equal((await call(backend, 'kujo_receipt', args, { ...auth, sessionId: 'other' })).code, 'receipt_unavailable');
    assert.equal((await call(backend, 'kujo_receipt', args, { ...auth, agentId: 'other' })).code, 'receipt_unavailable');
    await writeFile(evidencePath, JSON.stringify({ ...envelope, body: envelope.body + ' ' }));
    assert.equal((await call(backend, 'kujo_receipt', args)).code, 'receipt_integrity');
    await writeFile(evidencePath, bytes);
  }
  assert.equal(await readFile(filename, 'utf8'), 'PRIVATE_FIXTURE_VALUE\n');
});

test('repository workspace policy, trust and revoked authority fail closed', async () => {
  assert.equal((await call(backend, 'kujo_patchbrief', {}, { ...auth, fsPolicy: { workspaceOnly: true, root: dir } })).code, 'workspace_denied');
  assert.equal((await call(backend, 'kujo_patchbrief', {}, { ...auth, sandboxed: true })).code, 'workspace_denied');
  assert.equal((await call(backend, 'kujo_patchbrief', {}, { ...auth, assertInvocationCurrent() { throw Error('revoked'); } })).code, 'admission_failed');
  await chmod(workspace, 0o777);
  try { assert.equal((await call(backend, 'kujo_patchbrief')).code, 'workspace_denied'); }
  finally { await chmod(workspace, 0o700); }
});

test('repository redirects and filters are denied before review and setup can recover', async () => {
  const alternates = join(workspace, '.git', 'objects', 'info', 'alternates');
  await writeFile(alternates, 'fixture\n');
  assert.equal((await call(backend, 'kujo_patchbrief')).code, 'checkout_layout_denied');
  await rm(alternates);
  for (const [key, value] of [['include.path', 'ignored'], ['core.worktree', '.'], ['remote.origin.promisor', 'true'], ['filter.fixture.clean', 'disabled']]) {
    git('config', key, value);
    try { assert.equal((await call(backend, 'kujo_patchbrief')).code, 'checkout_config_denied'); }
    finally { git('config', '--unset', key); }
  }
  assert.equal((await call(backend, 'kujo_patchbrief')).ok, true);
});

test('ShipCheck refuses symlinked release metadata and preserves the Git index', async () => {
  const target = join(dir, 'outside.md');
  const path = join(workspace, 'README.md');
  await writeFile(target, '# private fixture');
  await symlink(target, path);
  try {
    assert.equal((await call(backend, 'kujo_shipcheck')).code, 'shipcheck_layout_denied');
  } finally { await rm(path); }
  const index = join(workspace, '.git', 'index');
  const before = sha(await readFile(index));
  assert.equal((await call(backend, 'kujo_patchbrief')).ok, true);
  assert.equal(sha(await readFile(index)), before);
});

test('dependency replacement is detected and restoring the pinned bytes recovers', async () => {
  const path = join(artifactDirectory(lock.sources.patchbrief), 'patchbrief.kujo');
  const bytes = await readFile(path);
  await writeFile(path, Buffer.concat([bytes, Buffer.from('\n')]));
  try {
    assert.equal((await call(backend, 'kujo_patchbrief')).code, 'dependency_unavailable');
    assert.equal((await call(backend, 'kujo_doctor')).runtime.source_integrity.patchbrief, 'modified');
  } finally { await writeFile(path, bytes); }
  assert.equal((await call(backend, 'kujo_patchbrief')).ok, true);
});

test('busy and cancellation paths release concurrency slots', async () => {
  const controller = new AbortController();
  const a = call(backend, 'kujo_doctor', {}, auth, controller.signal);
  const b = call(backend, 'kujo_doctor');
  const c = call(backend, 'kujo_doctor');
  controller.abort();
  assert.equal((await a).code, 'cancelled');
  assert.equal((await c).code, 'busy');
  assert.equal((await b).ok, true);
  assert.equal((await call(backend, 'kujo_doctor')).ok, true);
});

test('operator-bound Dispatch runs with approval, tracks dependencies and detects drift', async () => {
  const check = (id, deps = []) => ({ id, name: 'Check artifact', type: 'tool', tool_name: 'kujo_artifact_sha256',
    output_key: id, depends_on: deps });
  const planFile = join(dir, 'plan.json');
  const actual = sha(await readFile(filename));
  const fixtureArtifact = { path: 'fixture.txt', sha256: actual };
  const plan = { workflow: { id: 'verify-artifacts', name: 'Verify artifacts', max_parallel_steps: 2,
    steps: [check('source'), check('independent'), check('repeat', ['source', 'independent'])] },
    artifacts: { source: fixtureArtifact, independent: fixtureArtifact, repeat: fixtureArtifact } };
  await writeFile(planFile, JSON.stringify(plan));
  const bound = cli('bind-workflow', '--workspace', workspace, '--plan-file', planFile);
  const inspected = await call(backend, 'kujo_workflow_inspect', { workflow_id: bound.workflow_id });
  assert.equal(inspected.plan_sha256, bound.plan_sha256);
  const args = { workflow_id: bound.workflow_id, plan_sha256: bound.plan_sha256, workspace_sha256: inspected.workspace_sha256 };
  assert.equal((await call(backend, 'kujo_workflow_run', args)).code, 'approval_required');
  const invoke = input => backend.call('kujo_workflow_run', input, auth, undefined, true, 'workflow-call', sha('fixture-approval'));
  assert.equal((await invoke({ ...args, plan_sha256: sha('wrong') })).code, 'workflow_plan_changed');
  const result = await invoke(args);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.evidence.steps.map(step => step.status), ['completed', 'completed', 'completed']);
  const status = await call(backend, 'kujo_workflow_status', { run_id: result.run_id });
  assert.equal(status.completion_confirmed, true);
  assert.equal(status.dispatch_artifacts_verified, true);
  const nativeTrace = join(setup.receipts, '..', 'workflow-runs', result.run_id, result.evidence.dispatch_run_id, 'trace.json');
  const traceBytes = await readFile(nativeTrace);
  assert.match(traceBytes.toString('utf8'), /Step started in parallel batch/);
  await writeFile(nativeTrace, 'tampered');
  try { assert.equal((await call(backend, 'kujo_workflow_status', { run_id: result.run_id })).code, 'workflow_integrity'); }
  finally { await writeFile(nativeTrace, traceBytes); }
  assert.equal(status.sha256, result.sha256);
  const replay = await invoke({ ...args, replay_of: result.run_id });
  assert.equal(replay.ok, true);
  assert.equal(replay.evidence.replay_of, result.run_id);
  assert.notEqual(replay.run_id, result.run_id);
  const history = await call(backend, 'kujo_workflow_history', { limit: 1 });
  assert.equal(history.items[0].run_id, replay.run_id);
  assert.equal(history.next_before, replay.run_id);
  assert.equal((await call(backend, 'kujo_workflow_history', { before: replay.run_id })).items[0].run_id, result.run_id);
  assert.deepEqual((await call(backend, 'kujo_workflow_history', {}, { ...auth, sessionId: 'other' })).items, []);
  assert.equal((await call(backend, 'kujo_workflow_status', { run_id: result.run_id }, { ...auth, sessionId: 'other' })).ok, false);
  await writeFile(filename, 'drift fixture');
  try {
    const failure = await invoke(args);
    assert.equal(failure.evidence.status, 'failed');
    assert.equal(failure.evidence.steps[0].status, 'failed');
  } finally { await writeFile(filename, 'PRIVATE_FIXTURE_VALUE\n'); }
});

test('canonical Eval and Workcell inline calls cannot request process or path checks', async () => {
  const evaluate = checks => call(backend, 'kujo_eval_inline', { document: JSON.stringify({ tests: checks }) });
  const params = { json: '{"enabled":true}', json_path: 'enabled', expected: true };
  const verified = await evaluate([{ check: 'json_value_equals', params }]);
  assert.equal(verified.passed, true);
  assert.equal((await evaluate([{ check: 'json_value_equals', params: { ...params, path: '/private' } }])).code, 'eval_check_denied');
  assert.equal((await evaluate([{ check: 'command_succeeds', params: {} }])).code, 'eval_check_denied');
  const workcell = await call(backend, 'kujo_workcell_inspect', { document: '{}' });
  assert.equal(workcell.valid, false);
  assert.equal(workcell.runtime_started, false);
});

test('canonical Redact and record validators withhold values and state effects', async () => {
  const document = 'Email qa.person@example.net.';
  const scan = await call(backend, 'kujo_redact_inline', { mode: 'scan', document });
  assert.ok(scan.ok && scan.detections > 0, JSON.stringify(scan));
  assert.doesNotMatch(JSON.stringify(scan), /qa.person/);
  const clean = await call(backend, 'kujo_redact_inline', { mode: 'sanitize', document });
  assert.equal(clean.ok, true, JSON.stringify(clean));
  assert.doesNotMatch(clean.sanitized, /qa.person/);
  const dossier = await call(backend, 'kujo_dossier_validate', { action: 'claim',
    document: JSON.stringify({ claim_text: 'The result is documented.', claim_kind: 'fact' }) });
  assert.equal(dossier.valid, true, JSON.stringify(dossier));
  assert.equal(dossier.recorded, false);
  const versionseal = await call(backend, 'kujo_versionseal_validate', { action: 'request', document: '{}' });
  assert.equal(versionseal.valid, false, JSON.stringify(versionseal));
  assert.equal(versionseal.recorded, false);
  assert.equal((await call(backend, 'kujo_versionseal_validate', { action: 'approve', document: '{}' })).code, 'record_action_denied');
});

test('isolated Workcell plans require an immutable image and one primary container', async () => {
  const { verifyRuntime } = await import('../src/host/platform.mjs');
  const { runWorker } = await import('../src/host/worker.mjs');
  const { inspectWorkcell, workcellDependencies } = await import('../src/host/workcell-runs.mjs');
  const runtime = await verifyRuntime();
  const source = await workcellDependencies();
  const digest = 'sha256:' + 'a'.repeat(64);
  const plan = {
    version: 1, name: 'local-test',
    runtime: { backend: 'docker', image: 'fixture:local', image_digest: digest, require_digest: true },
    workspace: { strategy: 'git-worktree', mount_path: '/workspace',
      scan: { max_files: 4096, max_bytes: 67108864, max_depth: 32 } },
    command: ['true'],
    resources: { cpus: 1, memory: '256m', pids: 64, timeout_ms: 1000, max_output_bytes: 65536 },
    network: { mode: 'none' }, filesystem: { read_only_root: true, tmpfs: ['/tmp'] },
  };
  const check = definition => inspectWorkcell(runtime, runWorker, JSON.stringify(definition), source);
  assert.equal((await check(plan)).code, 'workcell_policy_denied');
  plan.runtime.image = 'fixture@' + digest;
  assert.equal((await check(plan)).ok, true);
  plan.verification = { version: 1, commands: [{ name: 'separate-check', command: ['true'] }] };
  assert.equal((await check(plan)).code, 'workcell_policy_denied');
});

test('isolated Kujo source plans require the exact runtime digest and fixed argv', async () => {
  const { verifyRuntime } = await import('../src/host/platform.mjs');
  const { runWorker } = await import('../src/host/worker.mjs');
  const { inspectWorkcell, workcellDependencies } = await import('../src/host/workcell-runs.mjs');
  const runtime = await verifyRuntime();
  const source = await workcellDependencies();
  const image = 'local/kujo@sha256:' + 'a'.repeat(64);
  const generated = cli('plan-source-workcell', '--image', image, '--image-platform', 'linux-x64', '--mode', 'run', '--file', 'src/main.kujo');
  const verify = plan => inspectWorkcell(runtime, runWorker, JSON.stringify(plan), source);
  const reviewed = await verify(generated);
  assert.equal(reviewed.ok, true, JSON.stringify(reviewed));
  assert.deepEqual(reviewed.kujo_source, { mode: 'run', entry: 'src/main.kujo', runtime_sha256: lock.runtimes['linux-x64'].binary_sha256 });
  generated.command[4] = 'f'.repeat(64);
  assert.deepEqual((await verify(generated)).kujo_source, {});
  generated.command[4] = lock.runtimes['linux-x64'].binary_sha256;
  generated.command.push('--allow-net');
  assert.deepEqual((await verify(generated)).kujo_source, {});
  assert.throws(() => cli('plan-source-workcell', '--image', image, '--image-platform', 'linux-x64', '--mode', 'run', '--file', '../main.kujo'));
});

test('canonical MCP manifest validation rejects missing server without running commands', async () => {
  const result = await call(backend, 'kujo_mcp_validate', { document: '{"tools":[]}' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.valid, false);
  assert.equal(result.checks_executed, false);
});

test('canonical handoff binds the OpenClaw source and a pinned registry role', async () => {
  const result = await call(backend, 'kujo_handoff_prepare', {
    role: 'chain.code-reviewer', task: 'Review the scoped artifact', scope: 'Read-only', checks: 'Check the receipt.',
  });
  assert.equal(result.ok, true);
  assert.equal(result.native_target, 'kujo-chain-code-reviewer');
  assert.equal(result.handoff.source_agent, auth.agentId);
  assert.equal(result.delegated, false);
});

test('factory export binding verifies listed files and respects host workspace-only policy', async () => {
  const outside = join(dir, 'factory-output');
  await mkdir(outside, { mode: 0o700 });
  const artifact = join(outside, 'summary.json');
  const content = '{"review":"pass"}';
  await writeFile(artifact, content);
  const manifest = JSON.stringify({ schema: 'kujo.webops-factory.package/v1',
    files: [{ path: 'summary.json', bytes: Buffer.byteLength(content), sha256: sha(content) }] });
  await writeFile(join(outside, 'package.json'), manifest);
  const input = { factory_id: 'webops-factory', export_id: 'reviewed' };
  assert.equal((await call(backend, 'kujo_factory_verify_export', input)).code, 'factory_export_unavailable');
  const receipt = cli('bind-factory-export', '--workspace', workspace, '--factory', input.factory_id,
    '--export-directory', outside, '--manifest-sha256', sha(manifest), '--select', input.export_id);
  assert.equal(receipt.listed_files_verified, 1);
  assert.equal((await call(backend, 'kujo_factory_verify_export', input)).manifest_sha256, sha(manifest));
  assert.equal((await call(backend, 'kujo_factory_verify_export', input, { ...auth,
    fsPolicy: { workspaceOnly: true, root: setup.workspace } })).code, 'factory_export_denied');
  assert.equal((await call(backend, 'kujo_factory_verify_export', input, { ...auth,
    fsPolicy: { workspaceOnly: true, root: setup.workspace, readOnlyRoots: [outside] } })).ok, true);
  await writeFile(artifact, '{"review":"changed"}');
  assert.equal((await call(backend, 'kujo_factory_verify_export', input)).code, 'factory_export_drift');
});

test('factory verifier follows each pinned manifest layout', async () => {
  const cases = [
    {
      id: 'publishing-house-factory', manifest: 'output/package.json', artifact: 'output/article.md',
      document: { schema: 'kujo.publishing-house-factory.package/v1', files: [{ path: 'output/article.md', sha256: sha('review') }] },
    },
    {
      id: 'product-launch-factory', manifest: 'package/manifest.json', artifact: 'package/README.md',
      document: { schema: 'kujo.product-launch.package/v1', files: { 'README.md': sha('review') } },
    },
    {
      id: 'videoops-factory', manifest: 'review/decision.json', artifact: 'output/draft.mp4',
      document: { version: 'videoops-review-decision/v1', candidate_sha256: sha('review') },
    },
    {
      id: 'software-factory', manifest: 'manifest.json', artifact: 'release.txt',
      document: { schema: 'kujo.factory.export/v2', hashes: { 'release.txt': sha('review') } },
    },
  ];
  for (const { id, manifest, artifact, document } of cases) {
    const exportRoot = join(dir, id);
    const manifestPath = join(exportRoot, manifest);
    const raw = JSON.stringify(document);
    await mkdir(dirname(manifestPath), { recursive: true, mode: 0o700 });
    const artifactPath = join(exportRoot, artifact);
    await mkdir(dirname(artifactPath), { recursive: true, mode: 0o700 });
    await writeFile(artifactPath, 'review');
    await writeFile(manifestPath, raw);
    cli('bind-factory-export', '--workspace', workspace, '--factory', id,
      '--export-directory', exportRoot, '--manifest-sha256', sha(raw), '--select', id);
    const result = await call(backend, 'kujo_factory_verify_export', { factory_id: id, export_id: id });
    assert.equal(result.listed_files_verified, 1, JSON.stringify(result));
    assert.equal(result.bytes_verified, 6);
  }
});

test('disabling workspace preserves existing receipts and setup can rebind', async () => {
  const retained = await readdir(setup.receipts);
  cli('disable-workspace', '--workspace', setup.workspace);
  assert.equal((await call(backend, 'kujo_patchbrief')).code, 'workspace_denied');
  assert.deepEqual((await readdir(setup.receipts)).sort(), retained.sort());
  cli('setup', '--workspace', workspace);
  assert.equal((await call(backend, 'kujo_shipcheck')).code, 'shipcheck_disabled');
});

if (process.env.KUJO_AGENT_REGISTRY_CHECKOUT) {
  test('renders the pinned complete registry with unique native IDs and no default tools', () => {
    const registry = process.env.KUJO_AGENT_REGISTRY_CHECKOUT;
    const plan = cli('render-agents', '--registry', registry, '--select', 'all');
    assert.equal(plan.agents.length, 85);
    assert.equal(new Set(plan.agents.map(agent => agent.id)).size, plan.agents.length);
    assert.ok(plan.agents.every(agent => agent.tools.deny.length === 1 && agent.tools.deny[0] === '*'));
    const selected = cli('render-agents', '--registry', registry, '--select', 'team.chain-of-command');
    assert.equal(selected.agents.length, 28);
    assert.ok(selected.agents.every(agent => agent.kujo_id.startsWith('chain.')));
    const staged = cli('stage-agents', '--registry', registry, '--select', 'team.chain-of-command',
      '--dest', join(dir, 'staged-team'));
    assert.equal(staged.agentIds.length, 28);
  });

  test('rejects translated role instructions whose pinned bytes differ', async () => {
    const registry = join(dir, 'replacement-registry');
    const role = join(registry, 'chain-of-command', 'code-reviewer');
    await mkdir(role, { recursive: true });
    await writeFile(join(role, 'AGENT.md'), '# Modified fixture');
    assert.throws(() => execFileSync(process.execPath, ['bin/kujo-openclaw.mjs', 'render-agents',
      '--registry', registry, '--select', 'chain.code-reviewer'], { stdio: 'pipe' }), /pinned registry content/);
  });
}

test('canonical RunLedger stores approved status, scopes records and bounds reporting', async () => {
  const invoke = (tool, input = {}, ctx = auth, approval) =>
    backend.call('kujo_runledger_' + tool, input, ctx, undefined, true, 'ledger-call', approval);
  const grant = 'a'.repeat(64);
  const finishGrant = 'b'.repeat(64);
  const separate = { ...auth, sessionId: 'unrelated-ledger-session' };
  assert.equal((await invoke('start')).code, 'approval_required');
  assert.deepEqual((await invoke('report')).records, []);
  const first = await invoke('start', {}, auth, grant);
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = await invoke('start', {}, auth, finishGrant);
  assert.equal(second.ok, true, JSON.stringify(second));
  const page = await invoke('report', { limit: 1 });
  assert.equal(page.ok, true, JSON.stringify(page));
  assert.equal(page.status_counts.in_progress, 1);
  assert.equal(page.next_offset, 1);
  assert.equal((await invoke('report', { offset: 1 })).records.length, 1);
  assert.deepEqual((await invoke('report', {}, separate)).records, []);
  assert.equal((await invoke('finish', { run_id: first.run_id, status: 'pass' })).code, 'approval_required');
  assert.equal((await invoke('finish', { run_id: first.run_id, status: 'pass' }, separate, finishGrant)).ok, false);
  const result = await invoke('finish', { run_id: first.run_id, status: 'pass' }, auth, finishGrant);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.record.status, 'pass');
  assert.equal((await invoke('finish', { run_id: first.run_id, status: 'fail' }, auth, finishGrant)).code, 'run_already_finished');
  const state = dirname(setup.receipts);
  const binding = JSON.parse(await readFile(join(state, 'config.json')));
  const ledger = join(state, 'runledger', sha(JSON.stringify([binding.workspace_identity, sha(auth.agentId), sha(auth.sessionId)])), 'runs');
  const correlation = { run_id: first.run_id, watchdog_trace_id: 'c'.repeat(32), eval_run_id: 'eval-fixture' };
  assert.equal((await invoke('correlate', correlation)).code, 'approval_required');
  assert.equal((await invoke('correlate', correlation, separate, finishGrant)).ok, false);
  assert.equal((await invoke('correlate', { run_id: first.run_id }, auth, finishGrant)).code, 'invalid_correlation');
  const attached = await invoke('correlate', { run_id: first.run_id, watchdog_trace_id: correlation.watchdog_trace_id }, auth, grant);
  assert.equal(attached.ok, true, JSON.stringify(attached));
  const linked = await invoke('correlate', correlation, auth, finishGrant);
  assert.equal(linked.ok, true, JSON.stringify(linked));
  assert.equal(linked.external_evidence_verified, false);
  assert.equal((await invoke('correlate', { ...correlation, eval_run_id: 'different' }, auth, grant)).code, 'correlation_conflict');
  const stored = JSON.parse(await readFile(join(ledger, first.run_id + '.json')));
  assert.equal(stored.openclaw.start.session, sha(auth.sessionId));
  assert.equal(stored.openclaw.finish_approval_sha256, finishGrant);
  assert.equal(stored.start_commit, null);
  assert.equal(stored.correlation.eval_run_id, correlation.eval_run_id);
  assert.equal(stored.openclaw.correlations.watchdog_trace_id.approval_sha256, grant);
  assert.equal(stored.openclaw.correlations.eval_run_id.approval_sha256, finishGrant);
  assert.deepEqual(stored.tests, []);
  await symlink(filename, join(ledger, 'unexpected.json'));
  try { assert.equal((await invoke('report')).code, 'runledger_storage_denied'); }
  finally { await rm(join(ledger, 'unexpected.json')); }
});

test('Lens performs canonical offline flow safety checks and withholds document values', async () => {
  const validate = document => call(backend, 'kujo_lens_flow_validate', { document: JSON.stringify(document) });
  const valid = await validate({ name: 'PRIVATE_FIXTURE_VALUE', steps: [{ visit: 'http://localhost:3000' }] });
  assert.equal(valid.valid, true, JSON.stringify(valid));
  assert.equal(valid.browser_executed, false);
  assert.equal(valid.steps, 1);
  assert.doesNotMatch(JSON.stringify(valid), /PRIVATE_FIXTURE_VALUE/);
  const blocked = await validate({ steps: [{ click: { selector: '#delete', safe: true } }, { visit: 'https://example.com' }] });
  assert.equal(blocked.valid, false, JSON.stringify(blocked));
  assert.equal(blocked.problems, 2);
  assert.equal((await validate({})).phase, 'document');
});

test('canonical source inspection compiles and formats without executing source', async () => {
  const invoke = (operation, document) => call(backend, 'kujo_source_inspect', { operation, document });
  const check = await invoke('check', 'print("PRIVATE_FIXTURE_VALUE")\n');
  assert.equal(check.valid, true, JSON.stringify(check));
  assert.equal(check.source_executed, false);
  assert.doesNotMatch(JSON.stringify(check), /PRIVATE_FIXTURE_VALUE/);
  assert.equal((await invoke('lint', 'x := (')).valid, false);
  const lint = await invoke('lint', 'x := 1\nprint(x)\n');
  assert.equal(lint.valid, true, JSON.stringify(lint));
  assert.ok(Array.isArray(lint.findings));
  const format = await invoke('format', 'x:=1\nprint(x)\n');
  assert.equal(format.formatted_source, 'x := 1\nprint(x)\n');
  assert.equal(format.source_executed, false);
});

test('canonical MCP repository profile is read-only and withholds commands and paths', async () => {
  const name = join(workspace, 'package.json');
  await writeFile(name, JSON.stringify({ name: 'PRIVATE_FIXTURE_VALUE',
    scripts: { test: 'touch SHOULD_NOT_EXIST' } }));
  try {
    const result = await call(backend, 'kujo_mcp_repository_profile');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed_commands, false);
    assert.ok(result.files_scanned > 0);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE_VALUE|SHOULD_NOT_EXIST|fixture.txt|checkout/);
    await assert.rejects(readFile(join(workspace, 'SHOULD_NOT_EXIST')), { code: 'ENOENT' });
    assert.equal((await call(backend, 'kujo_mcp_repository_profile', {}, { ...auth, sandboxed: true })).code, 'workspace_denied');
  } finally { await rm(name); }
  await symlink(filename, name);
  try { assert.equal((await call(backend, 'kujo_mcp_repository_profile')).code, 'mcp_profile_layout_denied'); }
  finally { await rm(name); }
});

test('MCP refuses a checkout alias altered by canonical path trimming', async () => {
  const exact = join(dir, 'checkout-with-space ');
  await mkdir(exact, { mode: 0o700 });
  execFileSync('/usr/bin/git', ['-C', exact, 'init', '-q']);
  cli('setup', '--workspace', exact);
  assert.equal((await call(backend, 'kujo_mcp_repository_profile', {}, { ...auth, workspaceDir: exact })).code,
    'mcp_profile_layout_denied');
});

test('canonical Kennel declarations, Howl references and PackWrite pack rules use inline inputs only', async () => {
  const checked = await call(backend, 'kujo_kennel_validate', { document: '[package]\nname = "sample"\nversion = "1.0.0"\n' });
  assert.equal(checked.valid, true, JSON.stringify(checked));
  assert.equal(checked.dependencies_resolved, false);
  assert.equal((await call(backend, 'kujo_kennel_validate', { document: '[package]\nname = "sample"\n' })).valid, false);
  const howl = document => call(backend, 'kujo_howl_validate', { document: JSON.stringify(document) });
  const manifest = JSON.stringify({ cards: [{ id: 'test-card', title: 'Example', file: 'example.kujo' }] });
  const card = await howl({ 'howl.json': manifest, 'example.kujo': 'print(1)' });
  assert.equal(card.valid, true, JSON.stringify(card));
  assert.equal(card.rendered, false);
  assert.equal((await howl({ 'howl.json': manifest })).valid, false);
  assert.equal((await howl({ 'howl.json': manifest, '../../secret.txt': 'x' })).code, 'invalid_snapshot');
  const pack = { 'MASTER.md': '# Plan', 'phases/01-test.md': '# Check' };
  const summary = await call(backend, 'kujo_packwrite_summary', { document: JSON.stringify(pack) });
  assert.equal(summary.valid, false, JSON.stringify(summary));
  assert.equal(summary.phases, 1);
  assert.ok(summary.missing > 0);
  const result = await call(backend, 'kujo_packwrite_validate', { document: JSON.stringify(pack) });
  assert.equal(result.valid, false, JSON.stringify(result));
  assert.equal(result.errors, summary.errors);
  assert.equal(result.provider_called, false);
});

test('canonical offline RAG requires approval and binds query evidence to the exact session and digest', async () => {
  const doc = { document: JSON.stringify({ 'instructions.txt': 'Zebrafish observations describe coral reefs and aquatic habitats.',
    'astronomy.md': '# Orbit\nNeptune orbits the Sun.' }) };
  const invoke = (tool, input, ctx = auth, approval) => backend.call(tool, input, ctx, undefined, true, 'rag-call', approval);
  assert.equal((await invoke('kujo_rag_ingest', doc)).code, 'approval_required');
  assert.equal((await invoke('kujo_rag_ingest', { document: '{"../outside.txt":"x"}' }, auth, 'c'.repeat(64))).code, 'invalid_corpus');
  const saved = await invoke('kujo_rag_ingest', doc, auth, 'c'.repeat(64));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.documents, 2);
  assert.equal(saved.embedding_provider, 'hash');
  const exact = { index_id: saved.index_id, index_sha256: saved.index_sha256, question: 'What describes zebrafish observations?', limit: 1 };
  const found = await invoke('kujo_rag_query', exact);
  assert.equal(found.ok, true, JSON.stringify(found));
  assert.equal(found.citations[0].document, 'instructions.txt', JSON.stringify(found));
  assert.doesNotMatch(JSON.stringify(found), /coral reefs|aquatic habitats|question/);
  assert.equal((await invoke('kujo_rag_query', exact, { ...auth, sessionId: 'unrelated-rag-session' })).code, 'rag_index_unavailable');
  assert.equal((await invoke('kujo_rag_query', { ...exact, index_sha256: 'b'.repeat(64) })).code, 'rag_index_unavailable');
  const state = dirname(setup.receipts);
  const binding = JSON.parse(await readFile(join(state, 'config.json')));
  const scope = sha(JSON.stringify([binding.workspace_identity, sha(auth.agentId), sha(auth.sessionId)]));
  const index = join(state, 'rag', scope, saved.index_id + '.json');
  await writeFile(index, '{}');
  assert.equal((await invoke('kujo_rag_query', exact)).code, 'rag_index_unavailable');
});

test('Dossier report limits canonical state reads to the active checkout', async () => {
  const state = join(workspace, '.dossier');
  await mkdir(join(state, 'records'), { recursive: true, mode: 0o700 });
  try {
    const result = await call(backend, 'kujo_dossier_report');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.records, 0);
    const damaged = join(state, 'records', 'claim-example.json');
    await writeFile(damaged, '{"id":"claim-example"}');
    const counted = await call(backend, 'kujo_dossier_report');
    assert.equal(counted.record_counts.other, 1, JSON.stringify(counted));
    await link(filename, join(state, 'records', 'claim-linked.json'));
    assert.equal((await call(backend, 'kujo_dossier_report')).code, 'dossier_state_unavailable');
    assert.equal((await call(backend, 'kujo_dossier_report', {}, { ...auth, sandboxed: true })).code, 'workspace_denied');
  } finally { await rm(state, { recursive: true, force: true }); }
  await symlink(workspace, state);
  try { assert.equal((await call(backend, 'kujo_dossier_report')).code, 'dossier_state_unavailable'); }
  finally { await rm(state); }
});

test('Howl renders an actual Markdown card and Concord performs static artifact scans', async () => {
  const manifest = JSON.stringify({ cards: [{ id: 'test-card', title: 'Example', file: 'example.kujo' }] });
  const document = JSON.stringify({ 'howl.json': manifest, 'example.kujo': 'print(1)' });
  const card = await call(backend, 'kujo_howl_render', { document, card_id: 'test-card' });
  assert.equal(card.ok, true, JSON.stringify(card));
  assert.match(card.markdown, /print\(1\)/);
  assert.equal(card.sha256, sha(card.markdown));
  assert.equal((await call(backend, 'kujo_howl_render', { document, card_id: 'missing' })).code, 'howl_card_unavailable');
  const scan = await call(backend, 'kujo_concord_scan', { document: JSON.stringify({ 'README.md': '# Example',
    'VERSION': '0.2.0', 'kujo.toml': '[project]\nname = "example"\nversion = "0.3.0"\n' }) });
  assert.equal(scan.ok, true, JSON.stringify(scan));
  assert.equal(scan.cli_executed, false);
  assert.ok(scan.findings.spec_eval > 0, JSON.stringify(scan));
  const aligned = await call(backend, 'kujo_concord_scan', { document: JSON.stringify({
    'feature.spec.yml': 'acceptance_criteria:\n  - Local behavior passes\n',
    'tests/eval.json': '{"tests":[{"name":"behavior","check":"file_exists"}]}'
  }) });
  assert.equal(aligned.findings.spec_eval, 0, JSON.stringify(aligned));
  const refused = await call(backend, 'kujo_concord_scan', { document: JSON.stringify({
    'kennel.toml': '[package]\nname = "sample"\nentry = "../local.kujo"\n' }) });
  assert.equal(refused.code, 'snapshot_reference_denied', JSON.stringify(refused));
});

test('Foreman plans real checks and reports hypothetical decisions separately from evidence', async () => {
  const file = join(workspace, 'package.json');
  await writeFile(file, '{}');
  try {
    const plan = await call(backend, 'kujo_foreman_plan');
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(plan.plan_available, true);
    assert.ok(plan.checks.some(check => check.id === 'verify-node-tests'));
    assert.equal(plan.checks_executed, false);
  } finally { await rm(file); }
  const judged = await call(backend, 'kujo_foreman_judge', { document: '{}' });
  assert.equal(judged.simulated_disposition, 'BLOCKED', JSON.stringify(judged));
  assert.equal(judged.verified_evidence, false);
  assert.equal(judged.release_authorized, false);
});

test('Fence catches a forbidden import and Tribunal validates a local docket without a provider', async () => {
  const config = 'source_roots = ["src"]\n[zones.ui]\npaths = ["src/ui/**"]\ncannot_depend_on = ["core"]\n'
    + '[zones.core]\npaths = ["src/core/**"]\n';
  const files = { 'fence.toml': config, 'src/ui/page.js': 'import "../core/state.js";',
    'src/core/state.js': 'export const state = 1;' };
  const result = await call(backend, 'kujo_fence_check', { document: JSON.stringify(files) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.equal(result.violations, 1);
  assert.equal(result.adapters_executed, false);
  const review = await call(backend, 'kujo_tribunal_validate', { document: '# Proposal\n\n## Scope\nReview a local script.\n' });
  assert.equal(review.valid, true, JSON.stringify(review));
  assert.equal(review.review_started, false);
  assert.equal((await call(backend, 'kujo_tribunal_validate', { document: ' ' })).valid, false);
});

test('canonical language services emit bounded syntax evidence and local completion', async () => {
  const diag = await call(backend, 'kujo_source_inspect', { operation: 'diagnostics', document: 'x := (\n' });
  assert.ok(diag.findings.some(item => item.code === 'KUJOLSP001'), JSON.stringify(diag));
  assert.equal(diag.source_executed, false);
  const completed = await call(backend, 'kujo_source_inspect', { operation: 'complete', document: 'al\n', line: 1, column: 3 });
  assert.ok(completed.items.some(item => item.label === 'all'), JSON.stringify(completed));
  assert.equal((await call(backend, 'kujo_source_inspect', { operation: 'complete', document: 'al\n' })).code, 'invalid_position');
  assert.equal((await call(backend, 'kujo_source_inspect', { operation: 'diagnostics', document: 'from other import X' })).code,
    'editor_import_denied');
});

test('Watchdog uses only the operator-bound loopback route and withholds service payloads', async () => {
  let mode = 'healthy';
  let requests = 0;
  const server = createServer((req, response) => {
    requests++;
    assert.equal(req.url, '/healthz');
    assert.equal(req.headers.authorization, undefined);
    if (mode === 'redirect') response.writeHead(302, { location: 'http://127.0.0.1:' + server.address().port + '/unexpected' }).end();
    else if (mode === 'oversized') response.end('x'.repeat(5000));
    else response.end('{"ok":true,"data":{"status":"ok","service":"watchdog","private":"sentinel"}}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const local = createBackend({ watchdogPort: server.address().port });
  try {
    const healthy = await call(local, 'kujo_watchdog_health');
    assert.deepEqual(healthy, { ok: true, healthy: true, service: 'watchdog' });
    assert.equal((await call(local, 'kujo_watchdog_health', {}, { ...auth, sandboxed: true })).code, 'workspace_denied');
    mode = 'redirect';
    assert.equal((await call(local, 'kujo_watchdog_health')).code, 'watchdog_unavailable');
    mode = 'oversized';
    assert.equal((await call(local, 'kujo_watchdog_health')).code, 'watchdog_unavailable');
    assert.equal(requests, 3);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Foreman reads canonical exact-commit statistics and blocks unsafe repository Git configuration', async () => {
  const checkout = join(dir, 'foreman-checkout');
  await mkdir(checkout, { mode: 0o700 });
  const local = (...args) => execFileSync('/usr/bin/git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  const commit = name => local('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', name);
  local('init', '-q');
  await writeFile(join(checkout, 'fixture.txt'), 'base\n');
  local('add', 'fixture.txt');
  commit('base');
  const base_ref = local('rev-parse', 'HEAD');
  await writeFile(join(checkout, 'fixture.txt'), 'base\nPRIVATE_FOREMAN_CHANGE\n');
  local('add', 'fixture.txt');
  commit('head');
  const head_ref = local('rev-parse', 'HEAD');
  cli('setup', '--workspace', checkout);
  const ctx = { ...auth, workspaceDir: checkout };
  const input = { base_ref, head_ref };
  const result = await call(backend, 'kujo_foreman_change', input, ctx);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.files_changed, 1);
  assert.equal(result.insertions, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FOREMAN_CHANGE|fixture\.txt/);
  assert.equal((await call(backend, 'kujo_foreman_change', { ...input, head_ref: local('rev-parse', 'HEAD:fixture.txt') }, ctx)).code,
    'invalid_revision');
  await writeFile(join(checkout, 'large.txt'), 'long fixture line\n'.repeat(120000));
  local('add', 'large.txt');
  commit('oversized');
  const large = await call(backend, 'kujo_foreman_change', { ...input, head_ref: local('rev-parse', 'HEAD') }, ctx);
  assert.equal(large.code, 'foreman_diff_incomplete', JSON.stringify(large));
  local('config', 'filter.mock.clean', 'false');
  assert.equal((await call(backend, 'kujo_foreman_change', input, ctx)).code, 'checkout_config_denied');
});

test('canonical starters cover all four kinds and create only approved exact reviewed bytes', async () => {
  const starterCall = (tool, args, approval) =>
    backend.call('kujo_starter_' + tool, args, auth, undefined, true, 'starter-fixture', approval);
  for (const kind of ['script', 'agent', 'api', 'mcp']) {
    const name = 'starter-' + kind;
    const proposed = await starterCall('preview', { kind, name });
    assert.equal(proposed.ok, true, JSON.stringify(proposed).slice(0, 500));
    assert.ok(proposed.files.some(file => file.path === proposed.entrypoint));
    const input = proposed.creation_input;
    assert.equal((await starterCall('inspect', input)).status, 'missing');
    assert.equal((await starterCall('create', input)).code, 'approval_required');
    const grant = 'd'.repeat(64);
    assert.equal((await starterCall('create', { ...input, digest: 'a'.repeat(64) }, grant)).code, 'starter_changed');
    const created = await starterCall('create', input, grant);
    assert.equal(created.ok, true, JSON.stringify(created));
    try {
      const checked = await starterCall('inspect', input);
      assert.equal(checked.status, 'complete', JSON.stringify(checked));
      assert.equal((await starterCall('create', input, grant)).code, 'starter_output_exists');
      const changed = proposed.files.find(file => file.path === proposed.entrypoint);
      await writeFile(join(workspace, name, changed.path), 'modified\n');
      assert.equal((await starterCall('inspect', input)).status, 'changed');
    } finally { await rm(join(workspace, name), { recursive: true, force: true }); }
  }
  assert.equal((await starterCall('preview', { kind: 'script', name: 'safe', output_dir: '../other' })).code, 'starter_destination_denied');
});

test('canonical source execution previews hash the exact selected files without revealing their excerpts', async () => {
  const file = join(workspace, 'preview.kujo');
  const expected = 'print("PRIVATE_SOURCE_PREVIEW")\n';
  await writeFile(file, expected);
  try {
    const input = { mode: 'run', entry: 'preview.kujo', files: ['preview.kujo'] };
    assert.equal((await call(backend, 'kujo_source_preview', { ...input, args: ['private argument'] })).code, 'source_args_denied');
    const plan = await call(backend, 'kujo_source_preview', input);
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(plan.files[0].sha256, sha(expected));
    assert.equal(plan.source_executed, false);
    assert.doesNotMatch(JSON.stringify(plan), /PRIVATE_SOURCE_PREVIEW/);
    assert.equal((await call(backend, 'kujo_source_preview', { ...input, files: ['.git/config'] })).code, 'source_path_denied');
  } finally { await rm(file); }
});

test('canonical Kujo format requires approval and the reviewed standalone file digest', async () => {
  const file = 'format-fixture.kujo';
  const destination = join(workspace, file);
  const grant = 'e'.repeat(64);
  const source = 'x:=1\nprint(x)\n';
  const format = (input, approval) =>
    backend.call('kujo_source_format', input, auth, undefined, true, 'format-fixture', approval);
  await writeFile(destination, source);
  try {
    const input = { file, source_sha256: sha(source) };
    assert.equal((await format(input)).code, 'approval_required');
    assert.equal((await format({ ...input, file: '../format-fixture.kujo' }, grant)).code, 'source_path_denied');
    assert.equal((await format({ ...input, source_sha256: 'f'.repeat(64) }, grant)).code, 'source_changed');
    assert.equal(await readFile(destination, 'utf8'), source);
    const result = await format(input, grant);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, true);
    assert.equal(result.source_executed, false);
    assert.equal(result.formatted_sha256, sha(await readFile(destination)));
    assert.equal(await readFile(join(workspace, result.original_backup), 'utf8'), source);
    await rm(dirname(join(workspace, result.original_backup)), { recursive: true });
    assert.equal((await format({ file, source_sha256: result.formatted_sha256 }, grant)).changed, false);
  } finally {
    await rm(destination);
  }
  await symlink(filename, destination);
  try { assert.equal((await format({ file, source_sha256: sha(await readFile(filename)) }, grant)).code, 'source_changed'); }
  finally { await rm(destination); }
});

test('service bindings enforce operator paths, prevent credential echoes and deny mutations without approval', async () => {
  let requests = 0;
  let echo = false;
  const token = 'private-watchdog-fixture-value';
  const prior = process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN;
  process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN = token;
  const server = createServer((request, response) => {
    requests++;
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/api/stats');
    assert.equal(request.headers.authorization, 'Bearer ' + token);
    response.end(JSON.stringify(echo ? { token } : { ok: true, data: { total_requests: 3, prompt_summary: 'secret-provider-token' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const backend = createBackend({ services: {
    watchdogPort: port, leashPort: port, abilityGatewayPort: port, watchdogReadPaths: ['/api/stats'],
    abilityGatewayIds: ['kujo.cms.site.inspect'],
  } });
  const invoke = (tool, input, approval) => backend.call(tool, input, auth, undefined, true, 'service-fixture', approval);
  try {
    assert.equal((await invoke('kujo_leash_status', {})).configured, false);
    assert.equal((await invoke('kujo_watchdog_read', { path: '/api/stats?limit=3' })).code, 'watchdog_path_denied');
    assert.equal((await invoke('kujo_watchdog_read', { path: '/api/../proxy/v1' })).code, 'watchdog_path_denied');
    const result = await invoke('kujo_watchdog_read', { path: '/api/stats' });
    assert.deepEqual(result.data, { total_requests: 3 }, JSON.stringify(result));
    echo = true;
    const withheld = await invoke('kujo_watchdog_read', { path: '/api/stats' });
    assert.equal(withheld.code, 'watchdog_credential_echo', JSON.stringify(withheld));
    assert.ok(!JSON.stringify(withheld).includes(token));
    const event = { origin, event_json: '{"event_id":"fixture"}' };
    assert.equal((await invoke('kujo_leash_deliver', event)).code, 'approval_required');
    const grant = 'a'.repeat(64);
    assert.equal((await invoke('kujo_leash_deliver', { ...event, origin: 'http://127.0.0.1:1' }, grant)).code,
      'service_destination_changed');
    const input = { origin, descriptor_json: '{"abilityId":"kujo.cms.site.publish"}', input_json: '{}',
      invocation_id: 'fixture', idempotency_key: 'fixture' };
    assert.equal((await invoke('kujo_gateway_call', input)).code, 'approval_required');
    assert.equal((await invoke('kujo_gateway_call', input, grant)).code, 'gateway_ability_denied');
    assert.equal(requests, 2);
  } finally {
    if (prior === undefined) delete process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN;
    else process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN = prior;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('canonical Agents SDK offline examples run with deterministic no-network expectations', async () => {
  const result = await call(backend, 'kujo_agents_smoke');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.provider_requests, 0);
  assert.equal(result.examples.approval_agent.status, 'failed');
  assert.equal(result.examples.handoff_agent.status, 'completed');
  assert.equal(Object.keys(result.examples).length, 7);
  assert.ok(Object.values(result.examples).every(example => example.ok && !example.requires_network));
});

test('Casefile captures the exact approved log and retains redacted evidence without executing it', async () => {
  const path = join(workspace, 'casefile-fixture.log');
  const secret = 'secret-fixture-value';
  const log = 'assertion failed\ntoken=' + secret + '\n';
  await writeFile(path, log);
  const grant = '7'.repeat(64);
  const invoke = (tool, input, approval) =>
    backend.call(tool, input, auth, undefined, true, 'casefile-fixture', approval);
  try {
    const bound = cli('bind-casefile-log', '--workspace', workspace, '--source-file', path, '--select', 'fixture-log');
    const pick = await invoke('kujo_casefile_log', { log_id: bound.log_id });
    assert.equal(pick.log_sha256, sha(log));
    const input = { log_id: pick.log_id, log_sha256: pick.log_sha256 };
    assert.equal((await invoke('kujo_casefile_capture', input)).code, 'approval_required');
    await writeFile(path, log + 'changed\n');
    assert.equal((await invoke('kujo_casefile_capture', input, grant)).code, 'casefile_log_changed');
    await writeFile(path, log);
    const result = await invoke('kujo_casefile_capture', input, grant);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.command_executed, false);
    assert.ok(result.redactions > 0);
    const run = join(dirname(setup.receipts), 'casefile-runs', result.run_id);
    const artifact = join(run, 'evidence', result.case_id);
    assert.ok(!(await readdir(run)).includes('capture.log'));
    for (const [name, digest] of Object.entries(result.evidence_sha256)) {
      const bytes = await readFile(join(artifact, name));
      assert.equal(sha(bytes), digest);
      assert.ok(!bytes.includes(secret), name);
    }
    const admission = JSON.parse(await readFile(join(run, 'admission.json')));
    assert.equal(admission.approval_sha256, grant);
    assert.equal(admission.openclaw.session, sha(auth.sessionId));
  } finally {
    await rm(path);
  }
});

test('canonical MCP scaffold generation binds preview, writes exclusively and checks without starting the server', async () => {
  const output_dir = 'mcp-scaffold-fixture';
  const approve = '8'.repeat(64);
  const output = join(workspace, output_dir);
  const preview = await call(backend, 'kujo_mcp_scaffold_preview', { output_dir });
  assert.ok(preview.ok, JSON.stringify(preview));
  assert.equal(preview.writes, false);
  await assert.rejects(readFile(join(output, 'server', 'mcp.manifest.json')), { code: 'ENOENT' });
  const input = { output_dir, preview_sha256: preview.preview_sha256 };
  const generate = (args, approval) => backend.call('kujo_mcp_scaffold_generate', args, auth, undefined, true, 'mcp-fixture', approval);
  assert.equal((await generate(input)).code, 'approval_required');
  assert.equal((await generate({ ...input, preview_sha256: 'f'.repeat(64) }, approve)).code, 'mcp_preview_changed');
  assert.equal((await generate({ ...input, output_dir: '../escape' }, approve)).code, 'mcp_destination_denied');
  try {
    const generated = await generate(input, approve);
    assert.equal(generated.ok, true, JSON.stringify(generated));
    assert.equal(generated.syntax_checked, true);
    assert.equal(generated.self_check_passed, true);
    assert.equal(generated.server_started, false);
    const manifest = await readFile(join(output, 'server', 'mcp.manifest.json'));
    assert.equal(sha(manifest), generated.manifest_sha256);
    assert.equal((await generate(input, approve)).code, 'mcp_destination_exists');
  } finally { await rm(output, { recursive: true, force: true }); }
});

test('Scout and Scent use an exact committed snapshot and retain only approved evidence', async () => {
  const commit = execFileSync('/usr/bin/git', ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const grant = '9'.repeat(64);
  const invoke = (tool, input, approval) => backend.call(tool, input, auth, undefined, true, 'scans-fixture', approval);
  const scent = { commit, task: 'review committed fixture', budget: 10000 };
  assert.equal((await invoke('kujo_scout_inspect', { commit })).code, 'approval_required');
  assert.equal((await invoke('kujo_scent_pack', scent)).code, 'approval_required');
  const dry = await invoke('kujo_scent_pack', { ...scent, dry_run: true });
  assert.equal(dry.dry_run, true, JSON.stringify(dry));
  const packed = await invoke('kujo_scent_pack', scent, grant);
  const scanned = await invoke('kujo_scout_inspect', { commit }, grant);
  const state = dirname(setup.receipts);
  assert.equal(packed.ok, true, JSON.stringify(packed));
  assert.equal(scanned.ok, true, JSON.stringify(scanned));
  for (const [type, result] of [['scent', packed], ['scout', scanned]]) {
    const root = join(state, type + '-runs', result.run_id);
    const evidence = type === 'scout' ? join(root, 'evidence', result.scan_id) : join(root, 'evidence');
    for (const [name, hash] of Object.entries(result.evidence_sha256)) assert.equal(sha(await readFile(join(evidence, name))), hash);
    assert.ok(!(await readdir(root)).includes('checkout'));
    const admission = JSON.parse(await readFile(join(root, 'admission.json')));
    assert.equal(admission.commit, commit);
    assert.equal(admission.approval_sha256, grant);
  }
});

test('Watchdog recorder submits one canonical event with metadata-only hashed correlations', async () => {
  let event;
  const token = 'private-fixture-watchdog-telemetry';
  const previous = process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN;
  process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN = token;
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/telemetry/v2/batches');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    const chunks = [];
    for await (const bytes of req) chunks.push(bytes);
    const batch = JSON.parse(Buffer.concat(chunks));
    assert.equal(batch.schema_version, 'watchdog.telemetry.v2');
    assert.equal(batch.records.length, 1);
    [event] = batch.records;
    res.end('{"ok":true,"data":{"ok":true,"records":1}}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const service = createBackend({ services: { watchdogPort: server.address().port, watchdogTelemetry: true } });
  const invoke = approval => service.call('kujo_watchdog_record', { name: 'fixture.verification', status: 'ok' },
    auth, undefined, true, 'watchdog-fixture', approval);
  try {
    assert.equal((await invoke()).code, 'approval_required');
    const recorded = await invoke('a'.repeat(64));
    assert.equal(recorded.accepted, true, JSON.stringify(recorded));
    assert.equal(event.record_id, recorded.record_id);
    assert.equal(event.trace_id, recorded.trace_id);
    assert.deepEqual(event.content, []);
    assert.equal(event.attributes['openclaw.observation'], 'agent_report');
    assert.equal(event.references.find(ref => ref.type === 'session').id, sha(auth.sessionId));
  } finally {
    if (previous === undefined) delete process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN;
    else process.env.KUJO_OPENCLAW_WATCHDOG_TOKEN = previous;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('operator-scoped knowledge previews, builds, queries and recovers the canonical local index', async () => {
  const sources = join(workspace, 'knowledge-fixture');
  const file = join(sources, 'orbit.txt');
  const doc = 'Neptune is an ice giant orbiting the sun.';
  await mkdir(sources, { mode: 0o700 });
  await writeFile(file, doc);
  const backend = createBackend({ services: { knowledgePaths: ['knowledge-fixture'] } });
  const invoke = (tool, input = {}, ctx = auth, approval) => backend.call('kujo_knowledge_' + tool,
    input, ctx, undefined, true, 'knowledge-fixture', approval);
  const grant = 'a'.repeat(64);
  try {
    assert.equal((await invoke('status')).state, 'missing');
    const plan = await invoke('preview');
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(plan.files[0].sha256, sha(doc));
    assert.doesNotMatch(JSON.stringify(plan), /Neptune/);
    assert.equal((await invoke('preview', { path: '../outside' })).code, 'knowledge_corpus_denied');
    assert.equal((await invoke('index', { digest: plan.digest })).code, 'approval_required');
    assert.equal((await invoke('index', { digest: 'f'.repeat(64) }, auth, grant)).ok, false);
    const indexed = await invoke('index', { digest: plan.digest }, auth, grant);
    assert.equal(indexed.state, 'indexed', JSON.stringify(indexed));
    assert.equal((await invoke('status')).state, 'current');
    const query = await invoke('query', { question: 'What does Neptune orbit?' });
    assert.equal(query.ok, true, JSON.stringify(query));
    assert.ok(query.locations.some(item => item.path === 'corpus/orbit.txt'), JSON.stringify(query));
    assert.doesNotMatch(JSON.stringify(query), /ice giant/);
    assert.equal((await invoke('status', {}, { ...auth, sessionId: 'unrelated' })).state, 'missing');
    await writeFile(file, doc + ' changed');
    assert.equal((await invoke('status')).state, 'stale');
    assert.equal((await invoke('query', { question: 'Neptune' })).ok, false);
    assert.equal((await invoke('recover')).code, 'approval_required');
    assert.equal((await invoke('recover', {}, auth, grant)).recovered, false);
    await writeFile(file, doc);
    const store = join(workspace, '.kujo', 'knowledge');
    const [managed] = await readdir(store);
    const final = join(store, managed);
    const transaction = randomUUID();
    const backup = final + '.backup-' + transaction;
    const staged = final + '.staged-' + transaction;
    await rename(final, backup);
    await mkdir(staged, { mode: 0o700 });
    await writeFile(final + '.install-lock', JSON.stringify({
      schema: 'kujo.opencode.directory-transaction/v1', pid: Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).trim()), final, backup, staged, phase: 'preparing',
    }), { mode: 0o600 });
    assert.equal((await invoke('recover', {}, auth, grant)).recovered, true);
    assert.equal((await invoke('status')).state, 'current');
  } finally {
    await rm(sources, { recursive: true, force: true });
    await rm(join(workspace, '.kujo', 'knowledge'), { recursive: true, force: true });
  }
});

test('PackWrite and mock Tribunal generate verified private artifacts after approval', async () => {
  const { verifyRuntime } = await import('../src/host/platform.mjs');
  const runtime = await verifyRuntime();
  const response_json = execFileSync(runtime.path, ['run', join(artifactDirectory(lock.sources.packwrite), 'tests', 'fixture.kujo'),
    '--interpreter', '--untrusted'], { encoding: 'utf8', timeout: 10000 });
  const docket = await readFile(join(artifactDirectory(lock.sources.tribunal), 'examples', 'product-decision.md'), 'utf8');
  const grant = 'd'.repeat(64);
  const invoke = (tool, input, approval) => backend.call(tool, input, auth, undefined, true, 'document-product-fixture', approval);
  const packwrite = { prompt: '# Approved product brief\n\nBuild a validated fixture.', response_json };
  const tribunal = { document: docket, panel: 'executioner-only' };
  assert.equal((await invoke('kujo_packwrite_init', packwrite)).code, 'approval_required');
  assert.equal((await invoke('kujo_tribunal_review_mock', tribunal)).code, 'approval_required');
  const pack = await invoke('kujo_packwrite_init', packwrite, grant);
  assert.equal(pack.ok, true, JSON.stringify(pack));
  assert.equal(pack.validated, true);
  assert.equal(pack.provider_requests, 0);
  assert.ok(pack.evidence_sha256['MASTER.md']);
  const hearing = await invoke('kujo_tribunal_review_mock', tribunal, grant);
  assert.equal(hearing.ok, true, JSON.stringify(hearing));
  assert.equal(hearing.mock, true);
  assert.equal(hearing.integrity_verified, true);
  assert.equal(hearing.provider_requests, 0);
  assert.ok(hearing.evidence_sha256['receipt.json']);
});

test('Lens captures the approved origin and denies foreign loopback traffic and mutation methods', {
  skip: !process.env.KUJO_OPENCLAW_TEST_LENS_NODE_MODULES,
}, async () => {
  let approvedGets = 0;
  let mutationRequests = 0;
  let foreignRequests = 0;
  const foreign = createServer((_req, res) => { foreignRequests++; res.end('unexpected'); });
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const app = createServer((req, res) => {
    if (req.method !== 'GET') { mutationRequests++; res.end('unexpected'); return; }
    approvedGets++;
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html lang="en"><head><title>Fixture</title></head>
      <body><h1>Approved origin</h1><img alt="" src="http://127.0.0.1:${foreign.address().port}/wrong">
      <script>fetch('/no-mutation', {method:'POST'}).catch(()=>{})</script></body></html>`);
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const lensPort = app.address().port;
  const current = createBackend({ services: { lensPort, lensNodeModules: process.env.KUJO_OPENCLAW_TEST_LENS_NODE_MODULES } });
  const invoke = (url, approval) => current.call('kujo_lens_page_check', { url }, auth, undefined, true, 'lens-fixture', approval);
  const grant = 'b'.repeat(64);
  try {
    const url = 'http://127.0.0.1:' + lensPort + '/';
    assert.equal((await invoke(url)).code, 'approval_required');
    assert.equal((await invoke('http://127.0.0.1:65536/', grant)).code, 'lens_origin_denied');
    assert.equal((await invoke(url + 'sub/../', grant)).code, 'lens_origin_denied');
    assert.equal((await invoke('http://127.0.0.1:' + foreign.address().port + '/', grant)).code, 'lens_origin_denied');
    const result = await invoke(url, grant);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(approvedGets >= 1);
    assert.equal(foreignRequests, 0);
    assert.equal(mutationRequests, 0);
    const artifact = join(dirname(setup.receipts), 'lens-runs', result.run_id, 'report', 'lens-report.json');
    assert.equal(sha(await readFile(artifact)), result.report_sha256);
    const state = dirname(setup.receipts);
    assert.deepEqual((await readdir(join(state, 'lens-runs', result.run_id))).sort(), ['admission.json', 'report']);
    assert.ok(!(await readdir(join(state, 'home'))).some(entry => entry.startsWith('lens-')));
  } finally {
    foreign.closeAllConnections();
    app.closeAllConnections();
    await Promise.all([new Promise(resolve => foreign.close(resolve)), new Promise(resolve => app.close(resolve))]);
  }
});

test('Workcell admits only exact typed product commands and bounded exports', async () => {
  const { verifyRuntime } = await import('../src/host/platform.mjs');
  const { runWorker } = await import('../src/host/worker.mjs');
  const { inspectWorkcell, workcellDependencies } = await import('../src/host/workcell-runs.mjs');
  const runtime = await verifyRuntime();
  const source = await workcellDependencies();
  const image = 'fixture@sha256:' + 'a'.repeat(64);
  const inspect = definition => inspectWorkcell(runtime, runWorker, JSON.stringify(definition), source);
  const selections = [
    ['dispatch-decide', 'cp_' + 'f'.repeat(64)], ['foreman-repair', ''],
    ['foreman-verify', 'verify-kujo-check'], ['kennel-install', ''],
    ['muzzle-run', 'defaults'], ['workflow-loop', ''],
  ];
  for (const [mode, selection] of selections) {
    const definition = cli('plan-source-workcell', '--image', image, '--image-platform', 'linux-x64',
      '--mode', mode, '--operation-selection', selection);
    const view = await inspect(definition);
    assert.equal(view.ok, true, JSON.stringify(view));
    assert.equal(view.kujo_product.mode, mode);
    assert.equal(view.kujo_product.selection, selection);
    assert.match(view.kujo_product.source_revision, /^[a-f0-9]{40}$/);
    const injected = structuredClone(definition);
    injected.command.push('--unexpected');
    assert.equal(Boolean((await inspect(injected)).kujo_product?.mode), false);
    const exported = structuredClone(definition);
    exported.artifacts.export = ['unexpected.txt'];
    assert.equal((await inspect(exported)).code, 'workcell_policy_denied');
    if (definition.artifacts.export.length) {
      definition.artifacts.export = [];
      assert.equal((await inspect(definition)).code, 'workcell_policy_denied');
    }
  }
});
