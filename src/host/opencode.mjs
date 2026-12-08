import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  artifactDirectory, lock, plugin, runtimeUnchanged, safePath, sourceState, validators, workspaceUnchanged,
} from './platform.mjs';

const exec = promisify(execFile);
const child = /^[a-z][a-z0-9_-]{0,63}$/;
const reserved = new Set(['node_modules', 'kennel_packages']);
const portableSource = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const secretPath = /(?:token|secret|credential|password)|\.(?:key|pem|pfx)$/i;

export async function handleOpenCode({ config, request, options, approval, verified }) {
  const { input, tool } = request;
  if (Buffer.byteLength(JSON.stringify(input)) > 32768) return { ok: false, code: 'request_limit' };
  const output = input.output_dir ?? input.name;
  if (tool === 'kujo_source_preview' && Object.hasOwn(input, 'args')) return { ok: false, code: 'source_args_denied' };
  if (tool === 'kujo_source_preview' && (!Array.isArray(input.files) || input.files.some(path =>
    typeof path !== 'string' || !portableSource.test(path) || secretPath.test(path) || path.split('/').some(part => reserved.has(part.toLowerCase()))))) {
    return { ok: false, code: 'source_path_denied' };
  }
  if (tool !== 'kujo_source_preview' && (!child.test(output) || reserved.has(output))) return { ok: false, code: 'starter_destination_denied' };
  if (tool === 'kujo_starter_create' && !approval) return { ok: false, code: 'approval_required' };
  const dependencies = { opencode: 'opencode' };
  if (input.kind === 'api') dependencies['crud-api'] = 'starter-crud';
  if (input.kind === 'mcp') dependencies.mcp = 'starter-mcp';
  const entries = Object.entries(dependencies);
  const states = await Promise.all(entries.map(([, pin]) => sourceState(pin, validators[pin], true)));
  if (states.some(state => state !== 'present')) {
    return { ok: false, code: 'opencode_dependency_unavailable', message: 'Run operator setup with --validators.' };
  }
  const sources = Object.fromEntries(entries.map(([name, pinName]) => {
    const pin = lock.sources[pinName];
    return [name, { commit: pin.revision, path: artifactDirectory(pin) }];
  }));
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
    return { ok: false, code: 'authority_changed' };
  }
  options.authorize();
  const payload = { project: config.repository, binary: verified.path, input, tool, source: sources.opencode.path, sources };
  const { stdout } = await exec(process.execPath, [join(plugin, 'src', 'host', 'opencode-worker.mjs'), JSON.stringify(payload)], {
    cwd: config.state, env: { PATH: safePath, LANG: 'C', HOME: join(config.state, 'home'), GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
    signal: options.signal, timeout: 30000, maxBuffer: 393216,
  });
  return JSON.parse(stdout);
}
