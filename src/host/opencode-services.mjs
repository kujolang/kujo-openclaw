import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { artifactDirectory, lock, runtimeUnchanged, sha, sourceState, validators, workspaceUnchanged } from './platform.mjs';

export const watchdogPaths = ['/healthz', '/readyz', '/api/stats'];
const endpoints = {
  kujo_watchdog_read: ['watchdogPort', 'KUJO_WATCHDOG'],
  kujo_watchdog_record: ['watchdogPort', 'KUJO_WATCHDOG'],
  kujo_leash_status: ['leashPort', 'KUJO_LEASH'],
  kujo_leash_deliver: ['leashPort', 'KUJO_LEASH'],
  kujo_gateway_list: ['abilityGatewayPort', 'KUJO_ABILITY_GATEWAY'],
  kujo_gateway_call: ['abilityGatewayPort', 'KUJO_ABILITY_GATEWAY'],
};

export function serviceTool(name) {
  return Object.hasOwn(endpoints, name);
}

function portAllowed(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function configuredPaths(paths) {
  return Array.isArray(paths) ? paths.filter(path => watchdogPaths.includes(path)) : [];
}

function configuredAbilities(abilityIds) {
  return Array.isArray(abilityIds) ? abilityIds.filter(id => typeof id === 'string' &&
    /^[a-z0-9][a-z0-9.-]{2,199}$/.test(id)) : [];
}

export function serviceAvailable(name, config) {
  if (name === 'kujo_leash_status') return true;
  const [key] = endpoints[name];
  if (!portAllowed(config[key])) return false;
  if (name === 'kujo_watchdog_record') return config.watchdogTelemetry === true;
  if (name === 'kujo_watchdog_read') return configuredPaths(config.watchdogReadPaths).length > 0;
  if (name.startsWith('kujo_gateway_')) return configuredAbilities(config.abilityGatewayIds).length > 0;
  return true;
}

function parseObject(document, maxBytes = 24000) {
  if (typeof document !== 'string' || Buffer.byteLength(document) > maxBytes) return null;
  try {
    const value = JSON.parse(document);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function serviceRequest(tool, input) {
  if (tool === 'kujo_leash_deliver') {
    const event = parseObject(input.event_json);
    const identity = event?.schema === 'kujo.intervention-request/v2' ? event.request_id : event?.event_id;
    if (typeof identity !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(identity)) return null;
    return { origin: input.origin, event };
  }
  if (tool === 'kujo_gateway_call') {
    const descriptor = parseObject(input.descriptor_json);
    const argumentsObject = parseObject(input.input_json);
    if (typeof descriptor?.abilityId !== 'string' || !argumentsObject) return null;
    return { origin: input.origin, tool: descriptor, input: argumentsObject, invocation_id: input.invocation_id,
      idempotency_key: input.idempotency_key, approval_id: input.approval_id };
  }
  return input;
}

function projectGateway(result, outputFields) {
  const { origin, receipt } = result;
  const fields = ['schema', 'receipt_id', 'invocation_id', 'ability_id', 'ability_version', 'definition_digest', 'status', 'surface'];
  const receiptProjection = Object.fromEntries(fields.filter(key => typeof receipt[key] === 'string' &&
    /^[a-zA-Z0-9_./:-]{1,240}$/.test(receipt[key])).map(key => [key, receipt[key]]));
  const data = result.result;
  const selected = data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(outputFields)
    ? Object.fromEntries(outputFields.filter(key => typeof key === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) &&
      Object.hasOwn(data, key) && (typeof data[key] === 'boolean' || Number.isFinite(data[key]) ||
      typeof data[key] === 'string' && data[key].length <= 120 && !/[\x00-\x1f]/.test(data[key])))
      .map(key => [key, data[key]]))
    : {};
  return { origin, receipt_projection: receiptProjection, receipt_json_sha256: sha(JSON.stringify(receipt)),
    result_projection: selected, server_receipt_validated: true };
}

async function submitWatchdog({ origin, moduleRoot, env, signal, batch }) {
  const { fetchService } = await import(pathToFileURL(join(moduleRoot, 'lib', 'loopback-http.mjs')));
  const token = env.KUJO_WATCHDOG_TOKEN;
  const response = await fetchService(new URL('/telemetry/v2/batches', origin), {
    method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    body: JSON.stringify(batch),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
      ...(env.KUJO_WATCHDOG_AUDIENCE ? { 'x-kujo-audience': env.KUJO_WATCHDOG_AUDIENCE } : {}) },
  });
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length;
    if (bytes > 8192) throw new Error('Unconfirmed Watchdog response capacity.');
    chunks.push(chunk);
  }
  if (!response.ok) return { ok: false, code: 'watchdog_ingest_rejected', http_status: response.status };
  const raw = Buffer.concat(chunks).toString('utf8');
  const result = JSON.parse(raw);
  if (!result.ok || !result.data?.ok || result.data.records !== 1 || raw.includes(token)) {
    throw new Error('Unconfirmed Watchdog persistence.');
  }
  return { ok: true, accepted: true, http_status: response.status };
}

export async function handleService({ tool, input, services, options, approval, config, verified, worker, context, version }) {
  if (!serviceAvailable(tool, services)) return { ok: false, code: 'service_unconfigured' };
  if (['kujo_leash_deliver', 'kujo_gateway_call', 'kujo_watchdog_record'].includes(tool) && !/^[a-f0-9]{64}$/.test(approval ?? '')) {
    return { ok: false, code: 'approval_required' };
  }
  const [key, prefix] = endpoints[tool];
  const origin = portAllowed(services[key]) ? new URL('http://127.0.0.1:' + services[key]).origin : null;
  const data = serviceRequest(tool, input);
  if (!data) return { ok: false, code: 'invalid_input' };
  if (tool === 'kujo_watchdog_read' && !configuredPaths(services.watchdogReadPaths).includes(data.path)) {
    return { ok: false, code: 'watchdog_path_denied' };
  }
  if (tool === 'kujo_gateway_call' && !configuredAbilities(services.abilityGatewayIds).includes(data.tool.abilityId)) {
    return { ok: false, code: 'gateway_ability_denied' };
  }
  if (Object.hasOwn(data, 'origin') && origin !== data.origin) return { ok: false, code: 'service_destination_changed' };
  if (await sourceState('opencode', validators.opencode, true) !== 'present') return { ok: false, code: 'opencode_dependency_unavailable' };
  const path = artifactDirectory(lock.sources.opencode);
  const env = {};
  if (origin) env[prefix + '_URL'] = origin;
  const token = process.env['KUJO_OPENCLAW_' + prefix.slice(5) + '_TOKEN'];
  const audience = process.env['KUJO_OPENCLAW_' + prefix.slice(5) + '_AUDIENCE'];
  if (token && token.length <= 16384 && /^[\x21-\x7e]+$/.test(token)) env[prefix + '_TOKEN'] = token;
  if (audience && audience.length <= 2048 && /^[\x21-\x7e]+$/.test(audience)) env[prefix + '_AUDIENCE'] = audience;
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
  options.authorize();
  if (tool === 'kujo_watchdog_record') {
    if (!env.KUJO_WATCHDOG_TOKEN) return { ok: false, code: 'watchdog_credential_unavailable' };
    const pin = lock.sources.watchdog;
    if (await sourceState('watchdog', validators.watchdog, true) !== 'present') return { ok: false, code: 'dependency_unavailable' };
    const eventId = sha(JSON.stringify([context.tool_call ?? '', approval]));
    const mapped = await worker(verified.path, 'watchdog-record.kujo', { context, input, event_id: eventId, approval, version }, {
      ...options, moduleRoot: artifactDirectory(pin), validator: 'watchdog', revision: pin.revision, allowClock: true,
    });
    if (!mapped.ok) return mapped;
    const record = mapped.batch.records[0];
    options.authorize();
    try {
      const outcome = await submitWatchdog({ origin, moduleRoot: path, env, signal: options.signal, batch: mapped.batch });
      return { ...outcome, record_id: record.record_id, trace_id: record.trace_id, observation: 'agent_report' };
    } catch {
      return { ok: false, code: 'watchdog_delivery_unconfirmed', record_id: record.record_id, trace_id: record.trace_id };
    }
  }
  try {
    let result;
    if (tool === 'kujo_watchdog_read') {
      const { readWatchdog } = await import(pathToFileURL(join(path, 'lib', 'watchdog-read.mjs')));
      options.authorize();
      const { origin, path: route, http_status, body } = await readWatchdog(data, { env, signal: options.signal });
      const projected = await worker(verified.path, 'watchdog-read.kujo', { path: route, body }, options);
      if (!projected.ok) return projected;
      result = { origin, path: route, http_status, data: projected.data };
    } else if (tool === 'kujo_leash_status' || tool === 'kujo_leash_deliver') {
      const { deliverLeash, leashStatus } = await import(pathToFileURL(join(path, 'lib', 'leash.mjs')));
      options.authorize();
      result = tool === 'kujo_leash_status' ? leashStatus(env) : await deliverLeash(data, { env, signal: options.signal });
    } else {
      const { listGateway, callGateway } = await import(pathToFileURL(join(path, 'lib', 'gateway.mjs')));
      options.authorize();
      if (tool === 'kujo_gateway_list') {
        const listing = await listGateway({ env, signal: options.signal });
        const allowed = new Set(configuredAbilities(services.abilityGatewayIds));
        result = { ...listing, tools: listing.tools.filter(item => allowed.has(item.abilityId)) };
      } else {
        const response = await callGateway(data, { env, signal: options.signal });
        const selected = Array.isArray(services.abilityGatewayOutput) &&
          services.abilityGatewayOutput.find(entry => entry.abilityId === data.tool.abilityId)?.fields;
        result = projectGateway(response, selected);
      }
    }
    if (token && JSON.stringify(result).includes(JSON.stringify(token).slice(1, -1))) {
      return { ok: false, code: 'service_credential_echo' };
    }
    return { ok: true, ...result, upstream_revision: lock.sources.opencode.revision };
  } catch (error) {
    const known = /^(?:gateway|watchdog|leash)_[a-z_]{1,64}$/;
    const upstreamStatus = error.code === 'gateway_execution_incomplete' ? error.details?.receipt?.status : undefined;
    return { ok: false, code: options.signal.aborted ? 'cancelled' : typeof error.code === 'string' && known.test(error.code) ? error.code : 'service_unconfirmed',
      ...(['denied', 'approval_required', 'failed', 'cancelled'].includes(upstreamStatus) ? { gateway_status: upstreamStatus } : {}) };
  }
}
