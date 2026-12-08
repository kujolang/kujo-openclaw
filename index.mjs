import { sha } from './src/host/platform.mjs';
import { supportedFactories } from './src/host/factory-exports.mjs';
import { approvalClock, workflowApprovals } from './src/host/approvals.mjs';
import { serviceAvailable, serviceRequest, serviceTool, watchdogPaths } from './src/host/opencode-services.mjs';
import { lensConfigured } from './src/host/lens-page.mjs';
import { knowledgePathAllowed } from './src/host/knowledge.mjs';
import { documentArtifactTool } from './src/host/document-artifacts.mjs';
import { workcellProducts } from './src/host/workcell-runs.mjs';
import { isScanProduct } from './src/host/scan-products.mjs';
import { createBackend, repositoryContext } from './src/host/backend.mjs';

const text = (maxLength, pattern) => ({ type: 'string', maxLength, ...(pattern ? { pattern } : {}) });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const choice = (...values) => ({ type: 'string', enum: values });
const array = (items, minItems, maxItems) => ({ type: 'array', items, minItems, maxItems });
const empty = {};
const serviceOrigin = text(25, '^http://127\\.0\\.0\\.1(?::[0-9]{1,5})?$');
const serviceIdentifier = text(160, '^[a-zA-Z0-9_.:-]{1,160}$');
const telemetryStatus = choice('unset', 'ok', 'error', 'cancelled', 'timeout', 'denied');
const telemetryRecord = { name: text(80, '^[a-z][a-z0-9_.-]{0,79}$'), status: telemetryStatus };
const leashInput = { origin: serviceOrigin, event_json: text(24000, '\\S') };
const gatewayInput = { origin: serviceOrigin, descriptor_json: text(24000, '\\S'), input_json: text(24000, '\\S'),
  invocation_id: serviceIdentifier, idempotency_key: serviceIdentifier, approval_id: serviceIdentifier };
const gatewayKeys = ['origin', 'descriptor_json', 'input_json', 'invocation_id', 'idempotency_key'];
const workflowName = text(63, '^[a-z][a-z0-9_-]{0,62}$');
const sha256 = text(64, '^[0-9a-f]{64}$');
const invocationId = text(50, '^[0-9]{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
const approvedPlan = { workflow_id: workflowName, plan_sha256: sha256, workspace_sha256: sha256, replay_of: invocationId };
const workcellPlan = { plan_id: workflowName, plan_sha256: sha256, workspace_sha256: sha256 };
const workcellKeys = Object.keys(workcellPlan);
const sourceWorkcell = ['kujo_source_execute', 'kujo_runtime_source_run'];
const sourceWorkcellPlan = 'kujo_source_workcell_plan';
const productLabels = {
  kujo_dispatch_checkpoint_decide: 'Apply one revision-bound Dispatch decision to a paused snapshot',
  kujo_foreman_repair: 'Apply an exact canonical Foreman repair to a disposable checkout',
  kujo_foreman_verify: 'Execute a selected canonical Foreman verification check',
  kujo_kennel_install: 'Install reviewed project dependencies offline through canonical Kennel',
  kujo_muzzle_run: 'Execute a reviewed Muzzle workflow under canonical policy enforcement',
  kujo_workflows_loop: 'Run the reviewed canonical Kujo Loop Engineering workflow',
};
const scoutInput = { commit: text(40, '^[a-f0-9]{40}$') };
const scentInput = { ...scoutInput, task: text(1000, '\\S'), budget: integer(256, 30000), dry_run: { type: 'boolean' } };
const mcpDestination = { output_dir: workflowName };
const approvedMcp = { ...mcpDestination, preview_sha256: sha256 };
const knowledgeName = { name: text(30, '^[a-z][a-z0-9_-]{0,29}$') };
const knowledgeCorpus = { ...knowledgeName, path: text(320) };
const knowledgeIndex = { ...knowledgeCorpus, digest: sha256 };
const knowledgeQuery = { ...knowledgeName, question: text(2000, '\\S') };
const packwriteInit = { prompt: text(24000, '\\S'), response_json: text(24000, '\\S') };
const tribunalMock = { document: text(24000, '\\S'), panel: choice('executioner-only', 'fast-two-model', 'strategic-five') };
const lensPage = { url: text(600, '^http://127\\.0\\.0\\.1(?::[0-9]{1,5})?(?:/[a-zA-Z0-9_./-]*)?$') };
const approvedLog = { log_id: workflowName, log_sha256: sha256 };
const logKeys = Object.keys(approvedLog);
const ledgerId = text(38, '^oc-[0-9]{13}-[0-9a-f]{20}$');
const ledgerFinish = { run_id: ledgerId, status: choice('pass', 'partial', 'fail', 'abandoned') };
const ledgerKeys = Object.keys(ledgerFinish);
const ledgerCorrelation = { run_id: ledgerId, watchdog_trace_id: text(32, '^[0-9a-f]{32}$'),
  eval_run_id: text(160, '^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$') };
const validCorrelation = input => valid(input, ledgerCorrelation, ['run_id']) &&
  Boolean(input.watchdog_trace_id || input.eval_run_id);
const starterName = text(64, '^[a-z][a-z0-9_-]{0,63}$');
const starter = { kind: choice('script', 'agent', 'api', 'mcp'), name: starterName, output_dir: starterName };
const reviewedStarter = { ...starter, digest: sha256 };
const approvedFormat = { file: text(69, '^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}\\.kujo$'), source_sha256: sha256 };
const formatKeys = Object.keys(approvedFormat);
const starterKeys = ['kind', 'name', 'digest'];
const document = { document: text(24000) };
const ragQuery = { index_id: text(36, '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  index_sha256: sha256, question: text(2000, '\\S'), limit: integer(1, 10) };
const tools = [
  ['kujo_doctor', 'Check Kujo runtime and local review readiness.', empty],
  ['kujo_discover', 'Find Kujo capabilities by kind, text or integration status.', {
    kind: choice('ability', 'agent', 'team', 'factory', 'skill', 'workflow'),
    integration: choice('local', 'native_projection', 'catalog'), query: text(100),
    offset: integer(0, 10000), limit: integer(1, 25),
  }],
  ['kujo_inspect', 'Read the source, contract and availability of one catalog ID.', {
    id: text(128, '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$'),
  }, ['id']],
  ['kujo_spec_validate', 'Check an inline Kujo Spec JSON document. Returns diagnostic counts without executing checks.', {
    document: text(24000),
  }, ['document']],
  ['kujo_dispatch_validate', 'Check an inline Dispatch workflow JSON document. Returns structural and routing results without running the workflow.', {
    document: text(24000),
  }, ['document']],
  ['kujo_eval_inline', 'Run canonical Kujo Eval JSON assertions without filesystem, shell or network access.', {
    document: text(24000),
  }, ['document']],
  ['kujo_workcell_inspect', 'Validate and inspect an inline Workcell definition without starting a runtime.', {
    document: text(24000),
  }, ['document']],
  ['kujo_source_inspect', 'Check, lint, format, diagnose, or complete inline Kujo source without running it.',
    { operation: choice('check', 'lint', 'format', 'diagnostics', 'complete'), document: text(24000),
      line: integer(1, 24001), column: integer(1, 24001) }, ['operation', 'document']],
  ['kujo_lens_page_check', 'After approval, capture a canonical Lens report for the configured local application origin.',
    lensPage, ['url'], true],
  ['kujo_lens_flow_validate', 'Dry-run Lens browser flow safety checks without opening a browser.',
    { document: text(24000) }, ['document']],
  ['kujo_kennel_validate', 'Validate inline Kennel TOML dependency declarations without resolving packages.', document, ['document']],
  ['kujo_howl_validate', 'Validate a Howl manifest and text references from a JSON map of relative paths to text.', document, ['document']],
  ['kujo_howl_render', 'Render a single supplied Howl card as Markdown.',
    { ...document, card_id: workflowName }, ['document', 'card_id']],
  ['kujo_concord_scan', 'Scan a supplied artifact snapshot for static Concord drift without running repository commands.',
    document, ['document']],
  ['kujo_fence_check', 'Check architecture imports in a standalone Fence snapshot supplied as a JSON file map.',
    document, ['document']],
  ['kujo_tribunal_validate', 'Validate inline Tribunal docket Markdown without starting a review.', document, ['document']],
  ['kujo_agents_smoke', 'Run the pinned Kujo Agents SDK examples offline and verify fixture outcomes.', empty],
  ['kujo_watchdog_record', 'After approval, send one metadata-only agent-reported event to local Watchdog.',
    telemetryRecord, ['name'], true],
  ['kujo_watchdog_read', 'Read one operator-allowlisted local Watchdog API path.',
    { path: choice(...watchdogPaths) }, ['path'], true],
  ['kujo_leash_status', 'Check local Leash configuration without sending a request.', empty, [], true],
  ['kujo_leash_deliver', 'After approval, deliver the exact intervention event JSON to the configured Leash daemon.',
    leashInput, Object.keys(leashInput), true],
  ['kujo_gateway_list', 'List descriptors for operator-allowlisted abilities on the local Kujo Ability Gateway.', empty, [], true],
  ['kujo_gateway_call', 'After approval, invoke an exact reviewed Ability Gateway descriptor and JSON input.',
    gatewayInput, gatewayKeys, true],
  ['kujo_source_preview', 'Preview an exact Kujo run or test file inventory and hashes without running source.',
    { mode: choice('run', 'test'), entry: text(1024), files: array(text(1024), 1, 256) },
    ['mode', 'files'], true],
  [sourceWorkcellPlan, 'Inspect an operator-bound Kujo run or test Workcell plan without executing it.',
    { plan_id: workflowName }, ['plan_id'], true],
  ['kujo_source_execute', 'After approval, execute the reviewed Kujo run or test plan in an isolated Workcell.',
    workcellPlan, workcellKeys, true],
  ['kujo_runtime_source_run', 'After approval, run a reviewed Kujo file in an isolated Workcell.',
    workcellPlan, workcellKeys, true],
  ...Object.entries(productLabels).map(([name, label]) =>
    [name, label + ' in an approved no-network Workcell.', workcellPlan, workcellKeys, true]),
  ['kujo_source_format', 'Apply canonical Kujo formatting to one reviewed checkout file after approval.',
    approvedFormat, formatKeys, true],
  ['kujo_starter_preview', 'Review all generated files for a canonical Kujo starter and its creation digest.',
    starter, ['kind', 'name'], true],
  ['kujo_starter_create', 'After native approval, create an exact reviewed starter in a new checkout directory.',
    reviewedStarter, starterKeys, true],
  ['kujo_starter_inspect', 'Check whether a checkout directory still matches its reviewed canonical starter.',
    reviewedStarter, starterKeys, true],
  ['kujo_foreman_change', 'Summarize the diff between two exact commits with canonical Foreman.',
    { base_ref: text(40, '^[0-9a-f]{40}$'), head_ref: text(40, '^[0-9a-f]{40}$') }, ['base_ref', 'head_ref'], true],
  ['kujo_foreman_plan', 'Plan canonical Foreman checks for the bound checkout without running them.', empty, [], true],
  ['kujo_foreman_judge', 'Simulate the canonical Foreman gate from a supplied run document. Returns no release authorization.',
    document, ['document']],
  ['kujo_packwrite_validate', 'Validate a PackWrite pack from a JSON map of relative paths to text.', document, ['document']],
  ['kujo_packwrite_summary', 'Summarize the validity and phase count of an inline PackWrite pack.', document, ['document']],
  ['kujo_watchdog_health', 'Probe the operator-configured local Watchdog health endpoint.', empty, [], true],
  ['kujo_dossier_report', 'Summarize locally retained Dossier records in the bound checkout.', { limit: integer(1, 100) }, [], true],
  ['kujo_knowledge_preview', 'Preview an operator-approved local corpus and its exact digest.',
    knowledgeCorpus, [], true],
  ['kujo_knowledge_index', 'After approval, transact an offline index for the exact local corpus digest.',
    knowledgeIndex, ['digest'], true],
  ['kujo_knowledge_status', 'Check whether this session’s managed index still matches the corpus.',
    knowledgeName, [], true],
  ['kujo_knowledge_query', 'Query this session’s current local knowledge index and return citation locations.',
    knowledgeQuery, ['question'], true],
  ['kujo_knowledge_recover', 'After approval, recover an abandoned managed knowledge index transaction.',
    knowledgeName, [], true],
  ['kujo_rag_ingest', 'Request approval to index inline text and Markdown in this session using offline Kujo RAG.',
    document, ['document'], true],
  ['kujo_rag_query', 'Search a digest-bound index in this session and return matching document locations.',
    ragQuery, ['index_id', 'index_sha256', 'question'], true],
  ['kujo_mcp_repository_profile', 'Profile the bound checkout for MCP generation with a canonical read-only scan.', empty, [], true],
  ['kujo_mcp_validate', 'Validate an inline canonical Kujo MCP manifest without running its server or commands.',
    { document: text(24000) }, ['document']],
  ['kujo_redact_inline', 'Scan or sanitize inline text with the Kujo Redact external-safe policy.',
    { mode: choice('scan', 'sanitize'), document: text(16000) }, ['mode', 'document']],
  ['kujo_dossier_validate', 'Validate a Dossier record shape without recording it.',
    { action: choice('claim', 'source', 'evidence', 'conflict', 'quotation', 'consent', 'rights', 'packet'), document: text(24000) },
    ['action', 'document']],
  ['kujo_versionseal_validate', 'Validate a VersionSeal request or decision shape without changing approval state.',
    { action: choice('request', 'reject', 'request-changes', 'revoke', 'expire'), document: text(24000) }, ['action', 'document']],
  ['kujo_workcell_plan', 'Inspect the immutable operator-bound Workcell definition and source commit.',
    { plan_id: workflowName }, ['plan_id'], true],
  ['kujo_workcell_doctor', 'Check the bound Workcell Docker engine and report canonical readiness without starting a container.',
    { plan_id: workflowName }, ['plan_id'], true],
  ['kujo_workcell_run', 'Request native approval and execute a locally pinned, no-network Workcell plan.',
    workcellPlan, workcellKeys, true],
  ['kujo_workcell_receipt', 'Verify a Workcell receipt from this exact agent, session and checkout.',
    { run_id: invocationId }, ['run_id'], true],
  ['kujo_changebucket', 'Measure Git working-tree change footprint in the authorized checkout and retain evidence.', empty, [], true],
  ['kujo_patchbrief', 'Summarize tracked working-tree changes and retain verification evidence.', empty, [], true],
  ['kujo_shipcheck', 'Scan release metadata and retain evidence. Enable ShipCheck in operator setup first.', empty, [], true],
  ['kujo_receipt', 'Check a retained receipt from this session and checkout.', {
    invocation_id: invocationId,
  }, ['invocation_id'], true],
  ['kujo_handoff_prepare', 'Prepare a bounded Dispatch handoff for an installed Kujo role. Use native sessions_spawn to delegate.',
    { role: text(128, '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$'), task: text(2000), scope: text(1000), checks: text(1000) },
    ['role', 'task', 'scope', 'checks']],
  ['kujo_factory_plan', 'Inspect the operator-bound Software Factory Python CLI verification plan.',
    { plan_id: workflowName }, ['plan_id'], true],
  ['kujo_factory_run', 'Request human approval to verify exact Python CLI cases through Software Factory in rootless Workcell.',
    workcellPlan, workcellKeys, true],
  ['kujo_factory_receipt', 'Check a Software Factory result from the active agent session.',
    { run_id: invocationId }, ['run_id'], true],
  ['kujo_factory_verify_export', 'Verify listed artifacts in an operator-bound local factory export.', {
    factory_id: choice(...supportedFactories), export_id: workflowName,
  }, ['factory_id', 'export_id'], true],
  ['kujo_packwrite_init', 'After approval, build and validate a PackWrite pack from an explicitly supplied offline response.',
    packwriteInit, Object.keys(packwriteInit), true],
  ['kujo_tribunal_review_mock', 'After approval, run a deterministic mock Tribunal hearing and verify its local evidence.',
    tribunalMock, ['document'], true],
  ['kujo_scout_inspect', 'After approval, scan an exact committed repository snapshot with Scout and retain local evidence.',
    scoutInput, ['commit'], true],
  ['kujo_scent_pack', 'Preview or generate an approved redacted Scent pack for an exact committed snapshot.',
    scentInput, ['commit', 'task'], true],
  ['kujo_mcp_scaffold_preview', 'Preview a canonical MCP scaffold for the bound checkout without writing files.',
    mcpDestination, [], true],
  ['kujo_mcp_scaffold_generate', 'After approval, generate and check a canonical MCP scaffold in a new checkout directory.',
    approvedMcp, ['preview_sha256'], true],
  ['kujo_casefile_log', 'Inspect the checksum of an operator-bound failure log without returning its contents.',
    { log_id: workflowName }, ['log_id'], true],
  ['kujo_casefile_capture', 'After approval, capture a redacted Casefile bundle from the exact reviewed local log.',
    approvedLog, logKeys, true],
  ['kujo_runledger_start', 'Request approval to open a session-scoped RunLedger record.', empty, [], true],
  ['kujo_runledger_finish', 'Request approval to record a terminal human verdict for a local RunLedger record.',
    ledgerFinish, ledgerKeys, true],
  ['kujo_runledger_correlate', 'After human approval, attach Watchdog or Eval identifiers to a run from this session.',
    ledgerCorrelation, ['run_id'], true],
  ['kujo_runledger_report', 'Report RunLedger entries from this session. Counts apply to the returned page.',
    { offset: integer(0, 1023), limit: integer(1, 25) }, [], true],
  ['kujo_workflow_inspect', 'Read an operator-bound Dispatch artifact verification plan.', {
    workflow_id: workflowName,
  }, ['workflow_id'], true],
  ['kujo_workflow_run', 'Request human approval and execute the exact inspected local Dispatch plan.',
    approvedPlan, ['workflow_id', 'plan_sha256', 'workspace_sha256'], true],
  ['kujo_workflow_history', 'List local Dispatch runs from this exact agent session and checkout.', {
    limit: integer(1, 25), before: invocationId,
  }, [], true],
  ['kujo_workflow_status', 'Inspect a Dispatch run from the active agent session.', {
    run_id: invocationId,
  }, ['run_id'], true],
];

function response(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, isError: !result.ok };
}

function validValue(value, rule) {
  if (rule.enum) return rule.enum.includes(value);
  if (rule.type === 'boolean') return typeof value === 'boolean';
  if (rule.type === 'integer') return Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
  if (rule.type === 'array') {
    return Array.isArray(value) && value.length >= rule.minItems && value.length <= rule.maxItems &&
      value.every(item => validValue(item, rule.items));
  }
  return typeof value === 'string' && value.length <= rule.maxLength && !value.includes('\0') &&
    (!rule.pattern || new RegExp(rule.pattern).test(value));
}

function valid(input, properties, required) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  if (required.some(key => !Object.hasOwn(input, key))) return false;
  return Object.entries(input).every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false;
    return validValue(value, properties[key]);
  });
}

export default {
  id: 'kujo-openclaw',
  name: 'Kujo OpenClaw',
  description: 'Local Kujo discovery and repository-review evidence',
  register(api) {
    const agents = new Set(Array.isArray(api.pluginConfig?.reviewAgents) ? api.pluginConfig.reviewAgents : []);
    const workflowAgents = new Set(Array.isArray(api.pluginConfig?.workflowAgents) ? api.pluginConfig.workflowAgents : []);
    const watchdogPort = api.pluginConfig?.watchdogPort;
    const services = api.pluginConfig ?? {};
    const backend = createBackend({ watchdogPort, services });
    const approvals = workflowApprovals(workflowAgents, input => valid(input, approvedPlan, ['workflow_id', 'plan_sha256', 'workspace_sha256']));
    const workcell = workflowApprovals(workflowAgents, input => valid(input, workcellPlan, workcellKeys), approvalClock, {
      name: 'kujo_workcell_run',
      title: 'Run local isolated Workcell plan',
      describe: input => `Execute operator-bound plan ${input.plan_id} in local Docker without network. Plan SHA-256 ${input.plan_sha256}, checkout SHA-256 ${input.workspace_sha256}.`,
    });
    const factory = workflowApprovals(workflowAgents, input => valid(input, workcellPlan, workcellKeys), approvalClock, {
      name: 'kujo_factory_run',
      title: 'Verify a Software Factory candidate',
      describe: input => `Run operator-bound Software Factory plan ${input.plan_id} in rootless Workcell. Plan SHA-256 ${input.plan_sha256}, checkout SHA-256 ${input.workspace_sha256}.`,
    });
    const ledgerStart = workflowApprovals(workflowAgents, input => valid(input, empty, []), approvalClock, {
      name: 'kujo_runledger_start',
      title: 'Open a local RunLedger record',
      describe: () => 'Create a record for this agent and session in the checkout’s private Kujo state.',
    });
    const ledgerFinishGate = workflowApprovals(workflowAgents, input => valid(input, ledgerFinish, ledgerKeys), approvalClock, {
      name: 'kujo_runledger_finish',
      title: 'Record a human verdict in RunLedger',
      describe: input => `Record verdict ${input.status} for ${input.run_id}. This approval supplies a verdict on the record.`,
    });
    const ledgerCorrelate = workflowApprovals(workflowAgents, validCorrelation, approvalClock, {
      name: 'kujo_runledger_correlate',
      title: 'Link evidence identifiers to a local RunLedger record',
      describe: input => `Link ${input.run_id} to Watchdog ${input.watchdog_trace_id ?? 'none'} and Eval ${input.eval_run_id ?? 'none'}.`,
    });
    const ragIngest = workflowApprovals(workflowAgents, input => valid(input, document, ['document']), approvalClock, {
      name: 'kujo_rag_ingest',
      title: 'Index the supplied text in local Kujo RAG',
      describe: input => `Store an offline index containing the supplied text in this session’s private workspace state. Corpus SHA-256 ${sha(input.document)}.`,
    });
    const sourceFormat = workflowApprovals(workflowAgents, input => valid(input, approvedFormat, formatKeys), approvalClock, {
      name: 'kujo_source_format', title: 'Apply Kujo formatting to a reviewed file',
      describe: input => `Format ${input.file} only when its exact source SHA-256 is ${input.source_sha256}.`,
    });
    const starterCreate = workflowApprovals(workflowAgents, input => valid(input, reviewedStarter, starterKeys), approvalClock, {
      name: 'kujo_starter_create', title: 'Create the reviewed Kujo starter',
      describe: input => `Create a new ${input.kind} starter in ${input.output_dir ?? input.name}. Review digest ${input.digest}.`,
    });
    const leash = workflowApprovals(workflowAgents, input => valid(input, leashInput, Object.keys(leashInput)) &&
      Boolean(serviceRequest('kujo_leash_deliver', input)), approvalClock, {
      name: 'kujo_leash_deliver', title: 'Deliver a local Leash intervention',
      describe(input) {
        const { event } = serviceRequest('kujo_leash_deliver', input);
        const id = event.schema === 'kujo.intervention-request/v2' ? event.request_id : event.event_id;
        return `Send Leash intervention ${id} to ${input.origin}. Event SHA-256 ${sha(input.event_json)}.`;
      },
    });
    const gateway = workflowApprovals(workflowAgents, input => valid(input, gatewayInput, gatewayKeys) &&
      /^[a-z0-9][a-z0-9.-]{2,199}$/.test(serviceRequest('kujo_gateway_call', input)?.tool.abilityId ?? ''), approvalClock, {
      name: 'kujo_gateway_call', title: 'Invoke a local Kujo Gateway ability',
      describe(input) {
        const data = serviceRequest('kujo_gateway_call', input);
        return `Invoke ${data.tool.abilityId} at ${input.origin}. Request ${input.invocation_id}. Descriptor SHA-256 ${sha(input.descriptor_json)}, input SHA-256 ${sha(input.input_json)}.`;
      },
    });
    const scout = workflowApprovals(workflowAgents, input => valid(input, scoutInput, ['commit']), approvalClock, {
      name: 'kujo_scout_inspect', title: 'Scan an immutable committed checkout with Scout',
      describe: input => `Scan commit ${input.commit} and retain local analysis artifacts in private Kujo state.`,
    });
    const scent = workflowApprovals(workflowAgents, input => valid(input, scentInput, ['commit', 'task']), approvalClock, {
      name: 'kujo_scent_pack', title: 'Write a local Scent context pack',
      describe: input => `Build an offline context pack from commit ${input.commit} with budget ${input.budget ?? 12000}. Task SHA-256 ${sha(input.task)}.`,
    });
    const mcp = workflowApprovals(workflowAgents, input => valid(input, approvedMcp, ['preview_sha256']), approvalClock, {
      name: 'kujo_mcp_scaffold_generate', title: 'Generate a reviewed MCP scaffold',
      describe: input => `Generate files in new directory ${input.output_dir ?? 'mcp-generated'} from this bound checkout. Preview SHA-256 ${input.preview_sha256}.`,
    });
    const casefile = workflowApprovals(workflowAgents, input => valid(input, approvedLog, logKeys), approvalClock, {
      name: 'kujo_casefile_capture', title: 'Capture a redacted local failure log',
      describe: input => `Capture Casefile evidence for log ${input.log_id} with SHA-256 ${input.log_sha256}.`,
    });
    const sourceGates = Object.fromEntries(sourceWorkcell.map(name => [name,
      workflowApprovals(workflowAgents, input => valid(input, workcellPlan, workcellKeys), approvalClock, {
        name, title: 'Execute an isolated Kujo source plan',
        describe: input => `Execute operator-bound Kujo source plan ${input.plan_id} in local Docker without network. Plan SHA-256 ${input.plan_sha256}, checkout SHA-256 ${input.workspace_sha256}.`,
      }),
    ]));
    const productGates = Object.fromEntries(Object.entries(productLabels).map(([name, title]) => [name,
      workflowApprovals(workflowAgents, input => valid(input, workcellPlan, workcellKeys), approvalClock, {
        name, title,
        describe: input => `${title}. Plan ${input.plan_id}, SHA-256 ${input.plan_sha256}, checkout SHA-256 ${input.workspace_sha256}.`,
      }),
    ]));
    const telemetry = workflowApprovals(workflowAgents, input => valid(input, telemetryRecord, ['name']), approvalClock, {
      name: 'kujo_watchdog_record', title: 'Record agent-reported metadata in local Watchdog',
      describe: input => `Record ${input.name} with reported status ${input.status ?? 'ok'}. The event contains hashed OpenClaw correlation identifiers without tool content.`,
    });
    const knowledgeWrite = workflowApprovals(workflowAgents, input => valid(input, knowledgeIndex, ['digest']), approvalClock, {
      name: 'kujo_knowledge_index', title: 'Index the reviewed local knowledge corpus',
      describe: input => `Build session knowledge index ${input.name ?? 'default'} for corpus SHA-256 ${input.digest} without network access.`,
    });
    const knowledgeRecover = workflowApprovals(workflowAgents, input => valid(input, knowledgeName, []), approvalClock, {
      name: 'kujo_knowledge_recover', title: 'Recover a local knowledge index',
      describe: input => `Recover the abandoned transaction for this session’s index ${input.name ?? 'default'}.`,
    });
    const packwrite = workflowApprovals(workflowAgents, input => valid(input, packwriteInit, Object.keys(packwriteInit)), approvalClock, {
      name: 'kujo_packwrite_init', title: 'Build a local PackWrite execution pack',
      describe: input => `Generate a validated pack without provider calls. Prompt SHA-256 ${sha(input.prompt)}. Supplied response SHA-256 ${sha(input.response_json)}.`,
    });
    const tribunal = workflowApprovals(workflowAgents, input => valid(input, tribunalMock, ['document']), approvalClock, {
      name: 'kujo_tribunal_review_mock', title: 'Run a local mock Tribunal hearing',
      describe: input => `Run panel ${input.panel ?? 'fast-two-model'} in mock mode. Docket SHA-256 ${sha(input.document)}.`,
    });
    const lens = workflowApprovals(workflowAgents, input => valid(input, lensPage, ['url']), approvalClock, {
      name: 'kujo_lens_page_check', title: 'Inspect the approved loopback page in Lens',
      describe: input => `Capture a fresh read-only Chromium session on ${input.url} and retain the canonical private Lens report.`,
    });
    const gates = { kujo_lens_page_check: lens, kujo_packwrite_init: packwrite, kujo_tribunal_review_mock: tribunal, kujo_knowledge_index: knowledgeWrite, kujo_knowledge_recover: knowledgeRecover, kujo_watchdog_record: telemetry, ...sourceGates, ...productGates, kujo_scent_pack: scent, kujo_scout_inspect: scout, kujo_mcp_scaffold_generate: mcp, kujo_casefile_capture: casefile, kujo_gateway_call: gateway, kujo_leash_deliver: leash, kujo_source_format: sourceFormat, kujo_starter_create: starterCreate, kujo_workflow_run: approvals, kujo_workcell_run: workcell, kujo_factory_run: factory,
      kujo_runledger_start: ledgerStart, kujo_runledger_finish: ledgerFinishGate, kujo_runledger_correlate: ledgerCorrelate, kujo_rag_ingest: ragIngest };
    const needsApproval = (name, input) => name !== 'kujo_scent_pack' || input?.dry_run !== true;
    api.on('before_tool_call', (event, ctx) =>
      needsApproval(event.toolName, event.params) ? gates[event.toolName]?.request(event, ctx) : undefined, { matcher: Object.keys(gates) });
    api.on('gateway_stop', () => {
      for (const gate of Object.values(gates)) gate.clear();
      backend.stop();
    });
    for (const [name, description, properties, required = [], scoped = false] of tools) {
      api.registerTool({
        contextVersion: 2,
        create(ctx) {
          const workflow = name === 'kujo_lens_page_check' || documentArtifactTool(name) || name.startsWith('kujo_knowledge_') || name === 'kujo_watchdog_record' || isScanProduct(name) || name.startsWith('kujo_mcp_scaffold_') || name.startsWith('kujo_casefile_') || sourceWorkcell.includes(name) || Object.hasOwn(workcellProducts, name) || name === sourceWorkcellPlan || name === 'kujo_source_format' || name === 'kujo_gateway_call' || name === 'kujo_leash_deliver' || name.startsWith('kujo_starter_') || name.startsWith('kujo_rag_') || name.startsWith('kujo_runledger_') || name.startsWith('kujo_workflow_') || (name.startsWith('kujo_workcell_') && scoped) ||
            ['kujo_factory_plan', 'kujo_factory_run', 'kujo_factory_receipt'].includes(name);
          const authorized = (workflow ? workflowAgents : agents).has(ctx.agentId) && repositoryContext(ctx);
          if (scoped && !authorized) return null;
          if (name === 'kujo_lens_page_check' && !lensConfigured(services)) return null;
          if (name.startsWith('kujo_knowledge_') &&
              !(Array.isArray(services.knowledgePaths) && services.knowledgePaths.some(knowledgePathAllowed))) return null;
          if (serviceTool(name) && !serviceAvailable(name, services)) return null;
          if (name === 'kujo_watchdog_health' && (!Number.isInteger(watchdogPort) || watchdogPort < 1 || watchdogPort > 65535)) return null;
          return {
            name, label: name, description,
            parameters: { type: 'object', additionalProperties: false, properties, required },
            async execute(callId, input, signal) {
              if (!valid(input, properties, required)) return response({ ok: false, code: 'invalid_input' });
              const gate = needsApproval(name, input) ? gates[name] : undefined;
              const approval = gate?.consume(name, callId, ctx, input);
              if (gate && !approval) return response({ ok: false, code: 'approval_required' });
              return response(await backend.call(name, input, ctx, signal, scoped || name === 'kujo_doctor' && authorized, callId, approval));
            },
          };
        },
      }, { name, optional: scoped || ['kujo_handoff_prepare', 'kujo_agents_smoke'].includes(name) || Object.hasOwn(properties, 'document'), workspaceAccess: scoped ? 'execute' : false });
    }
  },
};
