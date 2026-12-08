import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import { createServer } from 'node:http';
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { prepareProductFixtures, productTools } from './product-fixture.mjs';

const host = process.env.OPENCLAW_ENTRY;
if (!host) throw new Error('Set OPENCLAW_ENTRY to the installed OpenClaw openclaw.mjs.');
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const fixture = await mkdtemp(join(await realpath(process.env.KUJO_OPENCLAW_TEST_TMP ?? tmpdir()), 'kujo-claw-test-'));
const configPath = join(fixture, 'openclaw.json');
const scenario = process.env.KUJO_OPENCLAW_GATEWAY_MODE ??
  (process.env.KUJO_OPENCLAW_GATEWAY_APPROVAL === '1' ? 'approval' : 'embedded');
const gatewayMode = scenario !== 'embedded';
const both = scenario === 'isolated';
const workcellMode = scenario === 'workcell' || both;
const factoryMode = scenario === 'factory' || both;
const workcellTools = ['kujo_workcell_plan', 'kujo_workcell_run', 'kujo_workcell_receipt'];
const workcellChecks = ['kujo_workcell_doctor', ...workcellTools];
const ledgerTools = ['kujo_runledger_start', 'kujo_runledger_finish', 'kujo_runledger_report'];
const starterTools = ['kujo_starter_preview', 'kujo_starter_create', 'kujo_starter_inspect'];
const ragTools = ['kujo_rag_ingest', 'kujo_rag_query'];
const factoryTools = ['kujo_factory_plan', 'kujo_factory_run', 'kujo_factory_receipt'];
const sourceMode = scenario === 'source-workcell';
const sourcePlans = {};
const sourceTools = ['kujo_source_workcell_plan', 'kujo_runtime_source_run', 'kujo_source_execute', 'kujo_workcell_receipt'];
const productMode = scenario === 'workcell-products';
let productFixture;
const isolated = workcellMode || factoryMode || sourceMode || productMode;
const bindings = scenario === 'writebindings';
const casefileMode = scenario === 'casefile';
const casefileTools = ['kujo_casefile_log', 'kujo_casefile_capture', 'kujo_mcp_scaffold_preview', 'kujo_mcp_scaffold_generate',
  'kujo_scout_inspect', 'kujo_scent_pack'];
const knowledgeTools = ['kujo_knowledge_preview', 'kujo_knowledge_index', 'kujo_knowledge_status',
  'kujo_knowledge_query', 'kujo_knowledge_recover'];
let interrupted = false;
let scanCommit;
const documentMode = scenario === 'documents';
const browserModules = process.env.KUJO_OPENCLAW_TEST_LENS_NODE_MODULES;
const lensMode = documentMode && Boolean(browserModules);
const documentTools = ['kujo_packwrite_init', 'kujo_tribunal_review_mock', ...(lensMode ? ['kujo_lens_page_check'] : [])];
let lensFixture;
let productDocuments;
const serviceMode = scenario === 'services';
const serviceTools = ['kujo_agents_smoke', 'kujo_watchdog_read', 'kujo_leash_status', 'kujo_leash_deliver', 'kujo_gateway_list', 'kujo_gateway_call', 'kujo_watchdog_record'];
let serviceFixture;
const formatFixture = 'x:=1\nprint(x)\n';
const writeTools = ['kujo_runledger_start', 'kujo_runledger_correlate', 'kujo_source_format'];
const approving = ['approval', 'runledger'].includes(scenario) || bindings || casefileMode || serviceMode || documentMode || isolated;
const workcellFixture = process.env.KUJO_OPENCLAW_TEST_WORKCELL_DIRECTORY;
if (isolated && !workcellFixture) throw new Error('Set KUJO_OPENCLAW_TEST_WORKCELL_DIRECTORY to an engine-shared directory.');
const testRoot = isolated ? await mkdtemp(join(workcellFixture, 'openclaw-workcell-')) : fixture;
const workspace = join(testRoot, 'checkout');
const env = { ...process.env, OPENCLAW_STATE_DIR: join(fixture, 'host'), OPENCLAW_CONFIG_PATH: configPath,
  KUJO_OPENCLAW_STATE: join(testRoot, 'kujo'), OPENCLAW_SKIP_CHANNELS: '1', TMPDIR: fixture, SQLITE_TMPDIR: fixture };
const slowHost = process.env.KUJO_OPENCLAW_TEST_SLOW_HOST === '1';
const timings = {};
const delegatedMarker = 'Review Kujo fixture artifact QA-7812.';
let childRequested = false;
let gateway;
let chatClient;
let onChatEvent;
let approvalError;
let foremanRefs;
const decisions = [];
const modelCalls = [];
const seen = new Map();
let serverError;

function execute(argv, name, extra = {}) {
  const start = performance.now();
  const result = execFileSync(argv[0], argv.slice(1), { cwd: packageRoot, env, timeout: slowHost ? 360000 : 180000,
    maxBuffer: 2000000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...extra });
  if (name) timings[name] = Math.round(performance.now() - start);
  return result;
}
const claw = (...args) => [process.execPath, resolve(host), ...args];
const bin = (...args) => [process.execPath, 'bin/kujo-openclaw.mjs', ...args];
const git = (...args) => ['/usr/bin/git', '-C', workspace, ...args];

function turn(args) {
  return new Promise((resolve, reject) => {
    const argv = claw('agent', ...(gatewayMode ? [] : ['--local']), '--agent', 'main', '--timeout', '180', '--message', 'Run the fixture.', '--json', ...args);
    const child = spawn(argv[0], argv.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 195000);
    child.on('error', reject);
    child.on('close', status => {
      clearTimeout(timer);
      if (status === 0) resolve(stdout);
      else reject(new Error(`Agent fixture failed (${status}): ${stderr.slice(-3000)} ${stdout.slice(-3000)}`));
    });
  });
}

function readToolMessage(message) {
  const text = typeof message.content === 'string' ? message.content :
    message.content?.map(block => block.text ?? '').join('');
  try { return JSON.parse(text); } catch { return { nativeMessage: text }; }
}

function modelResult(payload, res) {
  const names = payload.tools?.map(row => row.function?.name) ?? [];
  modelCalls.push(names);
  const isChild = scenario === 'delegation' && payload.messages.some(row =>
    row.role === 'user' && JSON.stringify(row.content).includes(delegatedMarker));
  if (isChild) childRequested = true;
  const order = scenario === 'delegation' ? (isChild ? [] : ['kujo_handoff_prepare', 'sessions_spawn'])
    : productMode ? productTools
    : sourceMode ? sourceTools
    : both ? [...workcellChecks, ...factoryTools, ...ledgerTools, ...ragTools, ...starterTools]
    : factoryMode ? factoryTools
    : workcellMode ? workcellChecks
    : casefileMode ? [...casefileTools, ...knowledgeTools]
    : documentMode ? documentTools
    : serviceMode ? serviceTools
    : bindings ? writeTools
    : scenario === 'runledger' ? ['kujo_doctor', ...ledgerTools]
    : scenario === 'denied' ? ['kujo_workflow_inspect', 'kujo_workflow_run']
    : gatewayMode
    ? ['kujo_workflow_inspect', 'kujo_workflow_run', 'kujo_workflow_status', 'kujo_workflow_history']
    : ['kujo_doctor', 'kujo_discover', 'kujo_inspect', 'kujo_spec_validate', 'kujo_dispatch_validate',
       'kujo_eval_inline', 'kujo_foreman_change', 'kujo_source_preview', 'kujo_kennel_validate', 'kujo_howl_render', 'kujo_concord_scan', 'kujo_fence_check',
       'kujo_foreman_judge', 'kujo_packwrite_summary', 'kujo_tribunal_validate', 'kujo_mcp_repository_profile', 'kujo_source_inspect', 'kujo_lens_flow_validate', 'kujo_workcell_inspect', 'kujo_factory_verify_export', 'kujo_handoff_prepare', 'kujo_patchbrief', 'kujo_changebucket', 'kujo_shipcheck', 'kujo_receipt'];
  const results = payload.messages.filter(row => row.role === 'tool');
  for (const [index, row] of results.entries()) seen.set(order[index], readToolMessage(row));
  const name = order[results.length];
  if (casefileMode && name === 'kujo_knowledge_recover' && !interrupted) {
    interrupted = true;
    const store = join(workspace, '.kujo', 'knowledge');
    const [managed] = readdirSync(store);
    const final = join(store, managed);
    const transaction = randomUUID();
    const backup = final + '.backup-' + transaction;
    const staged = final + '.staged-' + transaction;
    renameSync(final, backup);
    mkdirSync(staged, { mode: 0o700 });
    writeFileSync(final + '.install-lock', JSON.stringify({
      schema: 'kujo.opencode.directory-transaction/v1', pid: Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).trim()), final, backup, staged, phase: 'preparing',
    }), { mode: 0o600 });
  }
  const inputs = {
    kujo_discover: { kind: 'factory' },
    kujo_inspect: { id: 'software-factory' },
    kujo_spec_validate: { document: '{"name":"Fixture","goal":"Verify the test document"}' },
    kujo_dispatch_validate: { document: '{}' },
    kujo_eval_inline: { document: JSON.stringify({ tests: [{ check: 'json_value_equals',
      params: { json: '{"verified":true}', json_path: 'verified', expected: true } }] }) },
    kujo_foreman_change: foremanRefs,
    kujo_source_preview: { mode: 'run', entry: 'preview.kujo', files: ['preview.kujo'] },
    kujo_starter_preview: { kind: 'script', name: 'reviewed-starter' },
    kujo_starter_create: seen.get('kujo_starter_preview')?.creation_input,
    kujo_starter_inspect: seen.get('kujo_starter_preview')?.creation_input,
    kujo_kennel_validate: { document: '[package]\nname = "fixture"\nversion = "1.0.0"\n' },
    kujo_howl_render: { document: JSON.stringify({ 'howl.json': JSON.stringify({ cards: [{ id: 'fixture', title: 'Example',
      file: 'example.kujo' }] }), 'example.kujo': 'print(1)' }), card_id: 'fixture' },
    kujo_concord_scan: { document: '{"README.md":"# Example"}' },
    kujo_fence_check: { document: JSON.stringify({
      'fence.toml': 'source_roots = ["src"]\n[zones.fixture]\npaths = ["src/**"]\n',
      'src/example.js': 'export const fixture = true;' }) },
    kujo_foreman_judge: { document: '{}' },
    kujo_packwrite_summary: { document: '{"MASTER.md":"# Example"}' },
    kujo_tribunal_validate: { document: '# Proposal\n\n## Scope\nReview a local script.' },
    kujo_rag_ingest: { document: '{"orbit.txt":"Neptune orbits the sun."}' },
    kujo_rag_query: { index_id: seen.get('kujo_rag_ingest')?.index_id,
      index_sha256: seen.get('kujo_rag_ingest')?.index_sha256, question: 'What does Neptune orbit?' },
    kujo_source_inspect: { operation: 'check', document: 'print(1)' },
    kujo_lens_flow_validate: { document: '{"steps":[{"visit":"http://localhost:3000"}]}' },
    kujo_workcell_inspect: { document: '{}' },
    kujo_factory_verify_export: { factory_id: 'webops-factory', export_id: 'native-fixture' },
    kujo_workflow_inspect: { workflow_id: 'fixture-workflow' },
    kujo_workflow_run: { workflow_id: 'fixture-workflow', plan_sha256: seen.get('kujo_workflow_inspect')?.plan_sha256,
      workspace_sha256: seen.get('kujo_workflow_inspect')?.workspace_sha256 },
    kujo_workflow_status: { run_id: seen.get('kujo_workflow_run')?.run_id },
    kujo_workflow_history: {},
    kujo_factory_plan: { plan_id: 'fixture-factory' },
    kujo_factory_run: { plan_id: 'fixture-factory', plan_sha256: seen.get('kujo_factory_plan')?.plan_sha256,
      workspace_sha256: seen.get('kujo_factory_plan')?.workspace_sha256 },
    kujo_factory_receipt: { run_id: seen.get('kujo_factory_run')?.run_id },
    kujo_watchdog_record: { name: 'fixture.verification', status: 'ok' },
    kujo_watchdog_read: { path: '/api/stats' },
    kujo_leash_deliver: serviceFixture && { origin: serviceFixture.leashOrigin, event_json: JSON.stringify(serviceFixture.event) },
    kujo_gateway_call: serviceFixture && { origin: serviceFixture.cmsOrigin,
      descriptor_json: JSON.stringify(seen.get('kujo_gateway_list')?.tools?.[0]),
      input_json: '{}', invocation_id: 'openclaw-cms-fixture', idempotency_key: 'openclaw-cms-fixture-key' },
    kujo_knowledge_index: { digest: seen.get('kujo_knowledge_preview')?.digest },
    kujo_knowledge_query: { question: 'What does Neptune orbit?' },
    kujo_scout_inspect: { commit: scanCommit },
    kujo_scent_pack: { commit: scanCommit, task: 'Review the fixture source', budget: 10000 },
    kujo_mcp_scaffold_preview: { output_dir: 'demo-mcp' },
    kujo_mcp_scaffold_generate: { output_dir: 'demo-mcp', preview_sha256: seen.get('kujo_mcp_scaffold_preview')?.preview_sha256 },
    ...productDocuments,
    ...productFixture?.plans,
    kujo_casefile_log: { log_id: 'fixture-log' },
    kujo_casefile_capture: { log_id: 'fixture-log', log_sha256: seen.get('kujo_casefile_log')?.log_sha256 },
    kujo_source_workcell_plan: { plan_id: 'fixture-source-test' },
    kujo_runtime_source_run: sourcePlans.run,
    kujo_source_execute: sourcePlans.test,
    kujo_source_format: { file: 'format.kujo', source_sha256: createHash('sha256').update(formatFixture).digest('hex') },
    kujo_runledger_correlate: { run_id: seen.get('kujo_runledger_start')?.run_id,
      watchdog_trace_id: 'c'.repeat(32), eval_run_id: 'eval-fixture' },
    kujo_runledger_finish: { run_id: seen.get('kujo_runledger_start')?.run_id, status: 'pass' },
    kujo_workcell_doctor: { plan_id: 'fixture-workcell' },
    kujo_workcell_plan: { plan_id: 'fixture-workcell' },
    kujo_workcell_run: { plan_id: 'fixture-workcell', plan_sha256: seen.get('kujo_workcell_plan')?.plan_sha256,
      workspace_sha256: seen.get('kujo_workcell_plan')?.workspace_sha256 },
    kujo_workcell_receipt: { run_id: seen.get(sourceMode ? 'kujo_source_execute' : 'kujo_workcell_run')?.run_id },
    kujo_handoff_prepare: { role: 'chain.code-reviewer', task: delegatedMarker, scope: 'Observe only', checks: 'Return a result.' },
    sessions_spawn: { task: JSON.stringify(seen.get('kujo_handoff_prepare')?.handoff),
      agentId: seen.get('kujo_handoff_prepare')?.native_target, runtime: 'subagent', mode: 'run',
      context: 'isolated', cleanup: 'keep', runTimeoutSeconds: 30 },
    kujo_receipt: { invocation_id: seen.get('kujo_patchbrief')?.invocation_id },
  };
  const args = inputs[name] ?? {};
  if (name && !names.includes(name)) throw new Error(`Missing native tool ${name}: ${names.join(', ')}`);
  const call = name ? { index: 0, id: `fixture-${results.length}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } } : null;
  const common = { id: 'chatcmpl-kujo-test', created: 1, model: payload.model };
  const finalText = isChild ? 'role-fixture-complete' : 'fixture-complete';
  if (!payload.stream) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ...common, object: 'chat.completion', choices: [{ index: 0,
      message: { role: 'assistant', content: call ? null : finalText,
        ...(call ? { tool_calls: [{ id: call.id, type: call.type, function: call.function }] } : {}) },
      finish_reason: call ? 'tool_calls' : 'stop' }] }));
    return;
  }
  res.setHeader('content-type', 'text/event-stream');
  function chunk(delta, finish_reason) {
    res.write('data: ' + JSON.stringify({ ...common, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
  }
  chunk({ role: 'assistant', ...(call ? { tool_calls: [call] } : { content: finalText }) }, null);
  chunk({}, call ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
}

async function startGateway(config) {
  const tcp = createTcpServer();
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve));
  const port = tcp.address().port;
  await new Promise(resolve => tcp.close(resolve));
  config.gateway = { mode: 'local', port, bind: 'loopback', auth: { mode: 'token', token: randomUUID() },
    controlUi: { enabled: approving, allowedOrigins: [`http://127.0.0.1:${port}`] } };
  await writeFile(configPath, JSON.stringify(config));
  env.OPENCLAW_GATEWAY_TOKEN = config.gateway.auth.token;
  Object.assign(process.env, env);
  const load = createRequire(resolve(host));
  const { GatewayClient } = await import(load.resolve('openclaw/plugin-sdk/gateway-runtime'));
  const argv = claw('gateway', 'run');
  gateway = spawn(argv[0], argv.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let gatewayLog = '';
  const append = data => { gatewayLog = (gatewayLog + data).slice(-12000); };
  gateway.stdout.on('data', append);
  gateway.stderr.on('data', append);
  const requested = new Set();
  function resolveFixtureApproval(event) {
    if (event.event !== 'plugin.approval.requested') return;
    const { id, request } = event.payload;
    const expected = productMode ? productTools
      : sourceMode ? sourceTools.slice(1, 3)
      : both ? [workcellTools[1], factoryTools[1], ...ledgerTools.slice(0, 2), ragTools[0], starterTools[1]]
      : factoryMode ? [factoryTools[1]]
      : workcellMode ? [workcellTools[1]]
      : casefileMode ? [casefileTools[1], casefileTools[3], ...casefileTools.slice(4), knowledgeTools[1], knowledgeTools[4]]
      : documentMode ? documentTools
      : serviceMode ? ['kujo_leash_deliver', 'kujo_gateway_call', 'kujo_watchdog_record']
      : bindings ? writeTools
      : scenario === 'runledger' ? ledgerTools.slice(0, 2)
      : ['kujo_workflow_run'];
    if (request.pluginId !== 'kujo-openclaw' || !expected.includes(request.toolName) || requested.has(id)) return;
    requested.add(id);
    const decision = 'allow-once';
    chatClient.request('plugin.approval.resolve', { id, decision }, { timeoutMs: 60000 })
      .then(() => decisions.push(decision), error => { approvalError = error; });
  }
  const build = JSON.parse(await readFile(join(dirname(host), 'dist/build-info.json'), 'utf8'));
  const chatReady = new Promise(resolve => {
    chatClient = new GatewayClient({ url: `ws://127.0.0.1:${port}`, token: config.gateway.auth.token, env,
      ...(approving
        ? { clientName: 'openclaw-control-ui', mode: 'webchat', clientBuildId: build.buildId, origin: `http://127.0.0.1:${port}` }
        : { clientName: 'gateway-client', mode: 'backend' }),
      scopes: ['operator.read', 'operator.write', 'operator.approvals'], caps: ['session-approval-recipients-v1'],
      onHelloOk: resolve,
      onEvent(event) {
        if (approving) resolveFixtureApproval(event);
        onChatEvent?.(event);
      },
    });
    chatClient.start();
  });
  await Promise.race([chatReady, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Gateway test clients did not connect: ' + gatewayLog)), slowHost ? 300000 : 120000);
    timer.unref();
  })]);
}

async function stopGateway() {
  await chatClient?.stopAndWait({ timeoutMs: 3000 });
  chatClient = undefined;
  if (!gateway || gateway.exitCode !== null || gateway.signalCode !== null) return;
  const stopped = new Promise(resolve => gateway.once('exit', resolve));
  gateway.kill('SIGTERM');
  const timer = setTimeout(() => gateway.kill('SIGKILL'), 10000);
  timer.unref();
  await stopped;
  clearTimeout(timer);
}

async function chatTurn() {
  const sessionKey = 'agent:main:main';
  const idempotencyKey = randomUUID();
  const completion = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The native chat turn did not finish.')), slowHost ? 420000 : isolated ? 300000 : 160000);
    timer.unref();
    onChatEvent = event => {
      if (event.event !== 'chat' || event.payload?.sessionKey !== sessionKey ||
          event.payload?.runId !== idempotencyKey) return;
      const payload = event.payload;
      if (!['final', 'error', 'aborted'].includes(payload.state)) return;
      clearTimeout(timer);
      if (payload.state === 'final') resolve(JSON.stringify(payload));
      else reject(new Error('The native chat turn ' + payload.state));
    };
  });
  if (approving) {
    await chatClient.request('sessions.messages.subscribe', { key: sessionKey, includeApprovals: true }, { timeoutMs: 90000 });
  }
  await chatClient.request('chat.send', { sessionKey, message: 'Run the fixture.', idempotencyKey }, { timeoutMs: 120000 });
  return completion;
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    modelResult(JSON.parse(Buffer.concat(chunks)), res);
  } catch (error) {
    serverError = error;
    res.writeHead(400).end(JSON.stringify({ error: { message: 'Fixture protocol mismatch' } }));
  }
});

try {
  await mkdir(workspace);
  await mkdir(env.OPENCLAW_STATE_DIR, { mode: 0o700 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const version = execute(claw('--version')).trim();
  assert.match(version, /^OpenClaw 2026\.11\.12 \(d8f98b6\)$/);
  execute(git('init', '-q'));
  await writeFile(join(workspace, 'fixture.txt'), 'before\n');
  execute(git('add', 'fixture.txt'));
  execute(git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'));
  if (!gatewayMode) {
    const base_ref = execute(git('rev-parse', 'HEAD')).trim();
    await writeFile(join(workspace, 'preview.kujo'), 'print(1)\n');
    execute(git('add', 'preview.kujo'));
    execute(git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'source preview'));
    foremanRefs = { base_ref, head_ref: execute(git('rev-parse', 'HEAD')).trim() };
  }
  if (sourceMode) {
    await mkdir(join(workspace, 'tests'));
    await writeFile(join(workspace, 'main.kujo'), 'print("isolated Kujo source")\n');
    await writeFile(join(workspace, 'tests', 'hello.kujo'), 'print("isolated Kujo test")\n');
    await writeFile(join(workspace, 'tests', 'hello.out'), 'isolated Kujo test\n');
    execute(git('add', 'main.kujo', 'tests'));
    execute(git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Kujo source fixture'));
  }
  if (bindings) await writeFile(join(workspace, 'format.kujo'), formatFixture);
  await writeFile(join(workspace, 'fixture.txt'), 'after\n');
  const setup = JSON.parse(execute(bin('setup', '--ship', '--validators', '--workspace', workspace), 'operatorSetupMs'));
  if (documentMode) {
    if (lensMode) {
      const counters = { approved: 0, mutation: 0, foreign: 0 };
      const foreign = createServer((_req, res) => { counters.foreign++; res.end('unexpected'); });
      await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
      const page = createServer((req, res) => {
        if (req.method !== 'GET') { counters.mutation++; res.end('unexpected'); return; }
        counters.approved++;
        res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html lang="en"><head><title>Fixture</title></head>
          <body><h1>Reviewed origin</h1><img alt="" src="http://127.0.0.1:${foreign.address().port}/other">
          <script>fetch('/change', {method:'POST'}).catch(()=>{})</script></body></html>`);
      });
      await new Promise(resolve => page.listen(0, '127.0.0.1', resolve));
      lensFixture = { page, foreign, counters, port: page.address().port };
    }
    const getFixtureRuntime = "import { verifyRuntime } from './src/host/platform.mjs'; console.log((await verifyRuntime()).path)";
    const runtime = execute([process.execPath, '--input-type=module', '-e', getFixtureRuntime]).trim();
    const lock = JSON.parse(await readFile(join(packageRoot, 'manifests', 'dependencies.json'), 'utf8'));
    const source = name => join(env.KUJO_OPENCLAW_STATE, 'artifacts', lock.sources[name].sha256);
    const response_json = execute([runtime, 'run', join(source('packwrite'), 'tests', 'fixture.kujo'),
      '--interpreter', '--untrusted']);
    productDocuments = {
      kujo_packwrite_init: { prompt: '# Reviewed fixture\n\nBuild a validated offline execution pack.', response_json },
      kujo_tribunal_review_mock: {
        document: await readFile(join(source('tribunal'), 'examples', 'product-decision.md'), 'utf8'),
        panel: 'executioner-only',
      },
      ...(lensMode ? { kujo_lens_page_check: { url: 'http://127.0.0.1:' + lensFixture.port + '/' } } : {}),
    };
  }
  if (casefileMode) {
    scanCommit = execute(git('rev-parse', 'HEAD')).trim();
    await mkdir(join(workspace, 'corpus'), { mode: 0o700 });
    await writeFile(join(workspace, 'corpus', 'orbit.txt'), 'Neptune is an ice giant orbiting the sun.');
    const path = join(workspace, 'failure.log');
    await writeFile(path, 'test assertion failed\ntoken=synthetic-casefile-token\n');
    execute(bin('bind-casefile-log', '--workspace', workspace, '--source-file', path, '--select', 'fixture-log'));
  }
  if (factoryMode) {
    const { KUJO_OPENCLAW_TEST_FACTORY: factory, KUJO_OPENCLAW_TEST_DOCKER: docker,
      KUJO_OPENCLAW_TEST_DOCKER_SOCKET: defaultSocket, KUJO_OPENCLAW_TEST_FACTORY_SOCKET } = process.env;
    const socket = KUJO_OPENCLAW_TEST_FACTORY_SOCKET ?? defaultSocket;
    if (!factory || !docker || !socket) throw new Error('Provide the pinned Software Factory and local rootless Docker engine.');
    const source = join(fixture, 'main.py');
    const cases = join(fixture, 'cases.json');
    await writeFile(source, 'import sys\nprint(int(sys.argv[1]) * 2)\n');
    await writeFile(cases, JSON.stringify([{ args: ['7'], stdout: '14\n', exitCode: 0 },
      { args: ['-3'], stdout: '-6\n', exitCode: 0 }]));
    execute(bin('bind-software-verification', '--workspace', workspace, '--factory-root', factory,
      '--source-file', source, '--cases-file', cases, '--select', 'fixture-factory',
      '--docker-bin', docker, '--docker-socket', socket));
  }
  if (productMode) productFixture = await prepareProductFixtures({ workspace, fixture, home: env.OPENCLAW_STATE_DIR, execute, bin, git });
  if (sourceMode) {
    const { KUJO_OPENCLAW_TEST_KUJO_IMAGE: image, KUJO_OPENCLAW_TEST_DOCKER: docker,
      KUJO_OPENCLAW_TEST_DOCKER_SOCKET: socket } = process.env;
    if (!image || !docker || !socket) throw new Error('Provide the immutable Kujo image, Docker CLI and Unix socket.');
    for (const mode of ['run', 'test']) {
      const path = join(fixture, mode + '-plan.json');
      const definition = execute(bin('plan-source-workcell', '--image', image, '--image-platform', 'linux-x64', '--mode', mode,
        ...(mode === 'run' ? ['--file', 'main.kujo'] : [])));
      await writeFile(path, definition);
      const bound = JSON.parse(execute(bin('bind-workcell', '--workspace', workspace, '--plan-file', path,
        '--select', 'fixture-source-' + mode, '--docker-bin', docker, '--docker-socket', socket)));
      sourcePlans[mode] = { plan_id: bound.plan_id, plan_sha256: bound.plan_sha256, workspace_sha256: bound.workspace_sha256 };
    }
  } else if (workcellMode) {
    const { KUJO_OPENCLAW_TEST_WORKCELL_PLAN: plan, KUJO_OPENCLAW_TEST_DOCKER: docker,
      KUJO_OPENCLAW_TEST_DOCKER_SOCKET: socket } = process.env;
    if (!plan || !docker || !socket) throw new Error('Provide the selected local Workcell plan, Docker CLI and Unix socket.');
    execute(bin('bind-workcell', '--workspace', workspace, '--plan-file', plan, '--select', 'fixture-workcell',
      '--docker-bin', docker, '--docker-socket', socket));
  } else if (gatewayMode && !factoryMode) {
    const planPath = join(fixture, 'workflow.json');
    const digest = createHash('sha256').update('after\n').digest('hex');
    await writeFile(planPath, JSON.stringify({ workflow: { id: 'fixture-workflow', name: 'Verify source artifact',
      steps: [{ id: 'source', name: 'Verify checksum', type: 'tool', tool_name: 'kujo_artifact_sha256', output_key: 'source' }] },
      artifacts: { source: { path: 'fixture.txt', sha256: digest } } }));
    execute(bin('bind-workflow', '--workspace', workspace, '--plan-file', planPath));
  }
  let factoryFiles;
  if (!gatewayMode) {
    const factory = join(workspace, 'factory-fixture');
    await mkdir(factory, { mode: 0o700 });
    if (process.env.KUJO_WEBOPS_EXPORT) {
      await cp(process.env.KUJO_WEBOPS_EXPORT, factory, { recursive: true });
      factoryFiles = 75;
    } else {
      const artifact = 'fixture-evidence';
      const digest = createHash('sha256').update(artifact).digest('hex');
      await writeFile(join(factory, 'artifact.txt'), artifact);
      await writeFile(join(factory, 'package.json'), JSON.stringify({ schema: 'kujo.webops-factory.package/v1',
        files: [{ path: 'artifact.txt', bytes: artifact.length, sha256: digest }] }));
      factoryFiles = 1;
    }
    const sha = createHash('sha256').update(await readFile(join(factory, 'package.json'))).digest('hex');
    execute(bin('bind-factory-export', '--workspace', workspace, '--factory', 'webops-factory', '--export-directory', factory,
      '--manifest-sha256', sha, '--select', 'native-fixture'));
  }
  const pack = JSON.parse(execute(['npm', 'pack', '--json', '--pack-destination', fixture], 'npmPackMs'))[0];
  execute(claw('plugins', 'install', '--force', '--accept-capabilities', join(fixture, pack.filename)), 'installMs');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  Object.assign(config, {
    agents: { defaults: { workspace: setup.workspace, model: { primary: 'kujo-fixture/kujo-fixture-v1' },
      sandbox: { mode: 'off' }, skipBootstrap: true } },
    tools: { allow: ['kujo-openclaw'], toolSearch: false },
    models: { mode: 'replace', providers: { 'kujo-fixture': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'local-fixture-token', api: 'openai-completions',
      models: [{ id: 'kujo-fixture-v1', name: 'Kujo Fixture', contextWindow: 65536, maxTokens: 4096 }],
    } } },
  });
  if (scenario === 'delegation') {
    const registry = process.env.KUJO_AGENT_REGISTRY_CHECKOUT;
    if (!registry) throw new Error('Set KUJO_AGENT_REGISTRY_CHECKOUT for the native delegation fixture.');
    const staged = JSON.parse(execute(bin('stage-agents', '--registry', registry, '--select', 'chain.code-reviewer',
      '--dest', join(fixture, 'staged-roles'))));
    execute(claw('config', 'patch', '--file', staged.patchFile, '--dry-run'));
    const patch = JSON.parse(await readFile(staged.patchFile, 'utf8'));
    config.agents = { ...config.agents, ownership: 'explicit',
      entries: { main: { workspace: setup.workspace, subagents: { allowAgents: staged.agentIds } }, ...patch.agents.entries } };
    config.tools.allow.push('sessions_spawn');
  }
  config.plugins.entries['kujo-openclaw'].config = { reviewAgents: ['main'], workflowAgents: ['main'] };
  if (casefileMode) config.plugins.entries['kujo-openclaw'].config.knowledgePaths = ['corpus'];
  if (lensMode) {
    Object.assign(config.plugins.entries['kujo-openclaw'].config, { lensPort: lensFixture.port, lensNodeModules: browserModules });
  }
  if (serviceMode) {
    const { startServiceFixtures } = await import('./service-fixtures.mjs');
    serviceFixture = await startServiceFixtures(join(fixture, 'services'), env);
    Object.assign(config.plugins.entries['kujo-openclaw'].config, serviceFixture.config);
  }
  await writeFile(configPath, JSON.stringify(config));
  const inspect = JSON.parse(execute(claw('plugins', 'inspect', 'kujo-openclaw', '--runtime', '--json'), 'runtimeInspectMs'));
  assert.equal(inspect.plugin.status, 'loaded', inspect.plugin.error);
  assert.equal(inspect.plugin.hookCount, 2);
  const skill = JSON.parse(execute(claw('skills', 'info', 'kujo-engineering', '--agent', 'main', '--json'), 'skillDiscoverMs'));
  assert.equal(skill.eligible, true);
  if (gatewayMode) await startGateway(config);
  const start = performance.now();
  let reply;
  try { reply = await (gatewayMode ? chatTurn() : turn([])); } catch (error) { throw serverError ?? error; }
  if (serverError) throw serverError;
  timings.nativeTurnMs = Math.round(performance.now() - start);
  assert.match(reply, /fixture-complete/);
  if (scenario === 'delegation') {
    const accepted = seen.get('sessions_spawn');
    assert.equal(accepted?.status, 'accepted', JSON.stringify([...seen]));
    assert.match(accepted.childSessionKey, /^agent:kujo-chain-code-reviewer:subagent:/);
    const completed = await chatClient.request('agent.wait', { runId: accepted.runId, timeoutMs: 30000 });
    assert.equal(completed.status, 'ok', JSON.stringify(completed));
    assert.equal(childRequested, true);
    assert.equal(seen.get('kujo_handoff_prepare')?.delegated, false);
  } else if (sourceMode) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, ['allow-once', 'allow-once'], JSON.stringify([...seen]));
    assert.equal(seen.get(sourceTools[0])?.kujo_source?.mode, 'test');
    for (const [name, mode] of [[sourceTools[1], 'run'], [sourceTools[2], 'test']]) {
      const result = seen.get(name);
      assert.equal(result?.ok, true, JSON.stringify(result));
      assert.equal(result.kujo_source.mode, mode);
      assert.equal(result.workload_succeeded, true);
      assert.equal(result.evidence_verified, true);
      assert.equal(result.cleanup_complete, true);
    }
    assert.equal(seen.get(sourceTools[3])?.receipt_sha256, seen.get(sourceTools[2])?.receipt_sha256);
  } else if (productMode) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, Array(productTools.length).fill('allow-once'), JSON.stringify([...seen]));
    for (const name of productTools) {
      const result = seen.get(name);
      assert.equal(result?.ok, true, JSON.stringify([name, result]));
      assert.equal(result.evidence_verified, true);
      assert.equal(result.cleanup_complete, true);
      assert.match(result.receipt_sha256, /^[a-f0-9]{64}$/);
    }
    const evidencePath = name => {
      const result = seen.get(name);
      return join(dirname(setup.receipts), 'workcell-runs', result.run_id, 'evidence', result.workcell_run_id);
    };
    const stdoutFor = name => readFile(join(evidencePath(name), 'stdout.log'), 'utf8');
    const dispatchEvidence = join(evidencePath(productTools[0]), 'artifacts', 'dispatch-runs', productFixture.dispatchRun);
    const dispatchState = JSON.parse(await readFile(join(dispatchEvidence, 'state.json'), 'utf8'));
    assert.equal(dispatchState.status, 'completed');
    const events = (await readFile(join(dispatchEvidence, 'control-events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.filter(row => row.kind === 'intervention_decision').map(row => row.details.decision.decision_id),
      [productFixture.decisionId]);
    const repair = await readFile(join(evidencePath(productTools[1]), 'changes.patch'), 'utf8');
    assert.match(repair, /^\+An operation with three words\.$/m);
    assert.equal(JSON.parse(await stdoutFor(productTools[2])).status, 'passed');
    const kennel = await readFile(join(evidencePath(productTools[3]), 'artifacts', 'kennel.lock'), 'utf8');
    assert.match(kennel, /name = "fixture-lib"/);
    assert.equal(JSON.parse(await stdoutFor(productTools[4])).status, 'success');
    assert.match(await stdoutFor(productTools[5]), /^Verdict: success$/m);
    assert.equal(await readFile(join(workspace, 'readme.txt'), 'utf8'), productFixture.original);
  } else if (isolated) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, Array(both ? 6 : 1).fill('allow-once'), JSON.stringify([...seen]));
    if (both) {
      assert.equal(seen.get(ragTools[0])?.embedding_provider, 'hash', JSON.stringify([...seen]));
      assert.equal(seen.get(ragTools[1])?.citations[0]?.document, 'orbit.txt', JSON.stringify([...seen]));
      assert.equal(seen.get(starterTools[1])?.ok, true, JSON.stringify(seen.get(starterTools[1])));
      assert.equal(seen.get(starterTools[2])?.status, 'complete', JSON.stringify(seen.get(starterTools[2])));
    }
    if (workcellMode) {
      const doctor = seen.get('kujo_workcell_doctor');
      assert.equal(doctor?.ready, true, JSON.stringify(doctor));
      assert.equal(doctor.checks.find(check => check.name === 'Docker daemon')?.status, 'passed');
    }
    for (const [enabled, names] of [[workcellMode, workcellTools], [factoryMode, factoryTools]]) {
      if (!enabled) continue;
      const result = seen.get(names[1]);
      const receipt = seen.get(names[2]);
      assert.equal(result?.ok, true, JSON.stringify([...seen]));
      assert.equal(receipt?.evidence_verified, true);
      assert.equal(receipt.receipt_sha256, result.receipt_sha256);
      if (names === workcellTools) assert.equal(result.cleanup_complete, true);
      else assert.equal(result.provider_calls, 0);
    }
  } else if (documentMode) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, Array(documentTools.length).fill('allow-once'));
    const [pack, hearing, lens] = documentTools.map(name => seen.get(name));
    assert.equal(pack?.validated, true, JSON.stringify(pack));
    assert.equal(pack.provider_requests, 0);
    assert.match(pack.evidence_sha256['MASTER.md'], /^[a-f0-9]{64}$/);
    assert.equal(hearing?.mock, true, JSON.stringify(hearing));
    assert.equal(hearing.integrity_verified, true);
    assert.equal(hearing.provider_requests, 0);
    assert.match(hearing.evidence_sha256['receipt.json'], /^[a-f0-9]{64}$/);
    if (lensMode) {
      assert.equal(lens?.ok, true, JSON.stringify(lens));
      assert.ok(lensFixture.counters.approved > 0);
      assert.equal(lensFixture.counters.mutation, 0);
      assert.equal(lensFixture.counters.foreign, 0);
      const report = await readFile(join(dirname(setup.receipts), 'lens-runs', lens.run_id, 'report', 'lens-report.json'));
      assert.equal(createHash('sha256').update(report).digest('hex'), lens.report_sha256);
    }
  } else if (casefileMode) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, Array(6).fill('allow-once'), JSON.stringify([...seen]));
    const result = seen.get(casefileTools[1]);
    assert.equal(result?.ok, true, JSON.stringify(result));
    assert.equal(result.command_executed, false);
    assert.ok(result.redactions > 0);
    const run = join(dirname(setup.receipts), 'casefile-runs', result.run_id);
    for (const [name, digest] of Object.entries(result.evidence_sha256)) {
      const artifact = await readFile(join(run, 'evidence', result.case_id, name));
      assert.equal(createHash('sha256').update(artifact).digest('hex'), digest);
      assert.ok(!artifact.includes('synthetic-casefile-token'), name);
    }
    assert.ok(!(await readdir(run)).includes('capture.log'));
    assert.equal(seen.get(knowledgeTools[1])?.state, 'indexed', JSON.stringify(seen.get(knowledgeTools[1])));
    assert.equal(seen.get(knowledgeTools[2])?.state, 'current');
    assert.equal(seen.get(knowledgeTools[3])?.locations[0]?.path, 'corpus/orbit.txt');
    assert.equal(seen.get(knowledgeTools[4])?.recovered, true, JSON.stringify(seen.get(knowledgeTools[4])));
    const scaffold = seen.get(casefileTools[3]);
    assert.equal(scaffold?.ok, true, JSON.stringify(scaffold));
    assert.equal(scaffold.self_check_passed, true);
    assert.equal(scaffold.server_started, false);
    for (const name of casefileTools.slice(4)) {
      const scan = seen.get(name);
      assert.equal(scan?.ok, true, JSON.stringify(scan));
      assert.equal(scan.commit, scanCommit);
      assert.ok(Object.keys(scan.evidence_sha256).length > 0);
    }
    assert.equal(scaffold.manifest_sha256, createHash('sha256').update(
      await readFile(join(workspace, 'demo-mcp', 'server', 'mcp.manifest.json'))).digest('hex'));
  } else if (serviceMode) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, Array(3).fill('allow-once'), JSON.stringify([...seen]));
    assert.equal(seen.get('kujo_agents_smoke')?.examples?.approval_agent?.ok, true);
    assert.equal(seen.get('kujo_watchdog_read')?.http_status, 200, JSON.stringify(seen.get('kujo_watchdog_read')));
    assert.equal(seen.get('kujo_leash_status')?.configured, true, JSON.stringify(seen.get('kujo_leash_status')));
    assert.equal(seen.get('kujo_leash_deliver')?.status, 'awaiting_decision', JSON.stringify(seen.get('kujo_leash_deliver')));
    assert.deepEqual(seen.get('kujo_gateway_list')?.tools?.map(item => item.abilityId), ['kujo.cms.site.inspect']);
    assert.equal(seen.get('kujo_gateway_call')?.receipt_projection?.status, 'succeeded', JSON.stringify(seen.get('kujo_gateway_call')));
    assert.equal(seen.get('kujo_gateway_call')?.result_projection?.service, 'CMS API');
    const telemetry = seen.get('kujo_watchdog_record');
    assert.equal(telemetry?.accepted, true, JSON.stringify(telemetry));
    await serviceFixture.verifyTelemetry(telemetry.record_id);

  } else if (bindings) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, Array(writeTools.length).fill('allow-once'), JSON.stringify([...seen]));
    const linked = seen.get('kujo_runledger_correlate');
    assert.equal(linked?.correlation.eval_run_id, 'eval-fixture', JSON.stringify(linked));
    assert.equal(linked?.external_evidence_verified, false);
    const result = seen.get('kujo_source_format');
    assert.equal(result?.changed, true, JSON.stringify(result));
    assert.equal(result.formatted_sha256, createHash('sha256').update(await readFile(join(workspace, 'format.kujo'))).digest('hex'));
  } else if (scenario === 'runledger') {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, ['allow-once', 'allow-once'], JSON.stringify([...seen]));
  } else if (scenario === 'denied') {
    assert.equal(seen.get('kujo_workflow_inspect')?.ok, true);
    assert.match(JSON.stringify(seen.get('kujo_workflow_run')), /approval.*(unavailable|required)/i);
    assert.equal(seen.get('kujo_workflow_run')?.run_id, undefined);
  } else if (gatewayMode) {
    if (approvalError) throw approvalError;
    assert.deepEqual(decisions, ['allow-once'], JSON.stringify([...seen]));
    assert.equal(seen.get('kujo_workflow_run')?.ok, true, JSON.stringify([...seen]));
    assert.equal(seen.get('kujo_workflow_status').completion_confirmed, true);
    assert.equal(seen.get('kujo_workflow_status').sha256, seen.get('kujo_workflow_run').sha256);
  } else {
    assert.equal(seen.get('kujo_doctor').runtime.workspace_bound, true);
    assert.equal(seen.get('kujo_discover').total, 5);
    assert.equal(seen.get('kujo_inspect').capability.id, 'software-factory');
    assert.equal(seen.get('kujo_spec_validate').valid, true);
    assert.equal(seen.get('kujo_dispatch_validate').valid, false);
    assert.equal(seen.get('kujo_eval_inline').passed, true);
    assert.equal(seen.get('kujo_foreman_change')?.files_changed, 1, JSON.stringify(seen.get('kujo_foreman_change')));
    assert.equal(seen.get('kujo_source_preview')?.source_executed, false, JSON.stringify(seen.get('kujo_source_preview')));
    assert.equal(seen.get('kujo_source_preview')?.files[0]?.path, 'preview.kujo');
    assert.equal(seen.get('kujo_kennel_validate')?.valid, true);
    assert.equal(seen.get('kujo_howl_render')?.rendered, true);
    assert.equal(seen.get('kujo_concord_scan')?.cli_executed, false);
    assert.equal(seen.get('kujo_fence_check')?.status, 'passed', JSON.stringify(seen.get('kujo_fence_check')));
    assert.equal(seen.get('kujo_foreman_judge')?.simulated_disposition, 'BLOCKED');
    assert.equal(seen.get('kujo_packwrite_summary')?.valid, false);
    assert.equal(seen.get('kujo_tribunal_validate')?.valid, true);
    assert.equal(seen.get('kujo_workcell_inspect').valid, false);
    assert.equal(seen.get('kujo_source_inspect').valid, true);
    assert.ok(seen.get('kujo_mcp_repository_profile')?.files_scanned > 0, JSON.stringify(seen.get('kujo_mcp_repository_profile')));
    assert.equal(seen.get('kujo_lens_flow_validate').browser_executed, false);
    assert.equal(seen.get('kujo_lens_flow_validate').valid, true);
    assert.equal(seen.get('kujo_factory_verify_export').listed_files_verified, factoryFiles);
    assert.equal(seen.get('kujo_handoff_prepare').native_target, 'kujo-chain-code-reviewer');
    for (const [name, id] of [
      ['kujo_patchbrief', 'kujo.patchbrief.changes.summarize'],
      ['kujo_changebucket', 'kujo.changebucket.changes.measure'],
      ['kujo_shipcheck', 'kujo.shipcheck.repository.scan'],
    ]) {
      assert.equal(seen.get(name)?.evidence?.ability_id, id, JSON.stringify(seen.get(name)));
      assert.equal(seen.get(name).ok, true);
    }
    assert.equal(seen.get('kujo_receipt').sha256, seen.get('kujo_patchbrief').sha256);
  }
  assert.equal(await readFile(join(workspace, 'fixture.txt'), 'utf8'), 'after\n');
  const retained = await readdir(setup.receipts);
  assert.equal(retained.length, gatewayMode ? 0 : 3);
  const receiptBytes = (await Promise.all(retained.map(name => readFile(join(setup.receipts, name)))))
    .reduce((sum, row) => sum + row.length, 0);
  let ledgerPath;
  let ledgerBefore;
  if (both || scenario === 'runledger') {
    assert.equal(seen.get(ledgerTools[0])?.record?.status, 'in_progress', JSON.stringify([...seen]));
    const finished = seen.get(ledgerTools[1])?.record;
    assert.equal(finished?.status, 'pass', JSON.stringify([...seen]));
    assert.deepEqual(seen.get(ledgerTools[2])?.records, [finished]);
    const root = join(dirname(setup.receipts), 'runledger');
    const [scope] = await readdir(root);
    ledgerPath = join(root, scope, 'runs', seen.get(ledgerTools[0]).run_id + '.json');
    ledgerBefore = await readFile(ledgerPath);
    const record = JSON.parse(ledgerBefore);
    assert.equal(record.status, 'pass');
    assert.match(record.openclaw.finish_approval_sha256, /^[0-9a-f]{64}$/);
  }
  await stopGateway();
  execute(claw('plugins', 'uninstall', 'kujo-openclaw', '--force'), 'uninstallMs');
  const after = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(after.plugins?.entries?.['kujo-openclaw']?.enabled ?? false, false);
  assert.equal(after.plugins?.entries?.['kujo-openclaw']?.config, undefined);
  assert.deepEqual((await readdir(setup.receipts)).sort(), retained.sort());
  if (ledgerPath) assert.deepEqual(await readFile(ledgerPath), ledgerBefore);
  let approved_products;
  let approved_documents;
  if (process.env.CI === 'true' && process.platform === 'linux' && !gatewayMode) {
    const stdout = execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: packageRoot, env: { ...process.env, KUJO_OPENCLAW_GATEWAY_MODE: 'casefile', KUJO_OPENCLAW_TEST_SLOW_HOST: '1' },
      stdio: ['ignore', 'pipe', 'inherit'], timeout: 480000, maxBuffer: 1048576, encoding: 'utf8',
    });
    approved_products = JSON.parse(stdout);
    approved_documents = JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: packageRoot, env: { ...process.env, KUJO_OPENCLAW_GATEWAY_MODE: 'documents', KUJO_OPENCLAW_TEST_SLOW_HOST: '1' },
      stdio: ['ignore', 'pipe', 'inherit'], timeout: 480000, maxBuffer: 1048576, encoding: 'utf8',
    }));
  }
  console.log(JSON.stringify({ host: version, node: process.version, platform: process.platform, arch: process.arch,
    archiveBytes: pack.size, installedBytes: pack.unpackedSize,
    archiveSha256: createHash('sha256').update(await readFile(join(fixture, pack.filename))).digest('hex'),
    nativeModelFixtureRequests: modelCalls.length,
    scenario, approved_products, approved_documents, lens_origin_counts: lensFixture?.counters, service_provenance: serviceFixture?.provenance, childRequested, nativeApprovalDecisions: decisions, registeredTools: inspect.plugin.toolNames, registeredHookCount: inspect.plugin.hookCount, skill: skill.name,
    exercisedTools: Object.fromEntries(seen), receiptBytes, timings }, null, 2));
} catch (error) {
  if (error.stderr) process.stderr.write(error.stderr);
  throw error;
} finally {
  if (lensFixture) {
    for (const origin of [lensFixture.page, lensFixture.foreign]) {
      origin.closeAllConnections();
      await new Promise(resolve => origin.close(resolve));
    }
  }
  await serviceFixture?.stop();
  await stopGateway();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  if (!process.env.KUJO_OPENCLAW_KEEP_FIXTURE) {
    await rm(fixture, { recursive: true, force: true });
    if (isolated) await rm(testRoot, { recursive: true, force: true });
  } else {
    console.error(`Fixture retained at ${fixture}`);
    if (isolated) console.error(`Isolated evidence retained at ${testRoot}`);
  }
}
