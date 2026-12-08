import { execFile } from 'node:child_process';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { mcpProfileLayoutAllowed } from './mcp-profile.mjs';
import { artifactDirectory, lock, runtimeUnchanged, safePath, sha, sourceState, validators, workspaceUnchanged } from './platform.mjs';
import { readBoundedBytes, singleLink } from './bounded-file.mjs';

const exec = promisify(execFile);
const directory = /^[a-z][a-z0-9_-]{0,62}$/;
const reserved = new Set(['node_modules', 'kennel_packages', 'vendor', 'dist', 'build', 'target']);

export async function handleMcpScaffold({ request, config, verified, worker, options, approval }) {
  const { input, tool } = request;
  const leaf = input.output_dir ?? 'mcp-generated';
  if (!directory.test(leaf) || reserved.has(leaf)) return { ok: false, code: 'mcp_destination_denied' };
  const preview = tool === 'kujo_mcp_scaffold_preview';
  if (!preview && !/^[a-f0-9]{64}$/.test(approval ?? '')) return { ok: false, code: 'approval_required' };
  const pin = lock.sources.mcp;
  if (await sourceState('mcp', validators.mcp, true) !== 'present') return { ok: false, code: 'dependency_unavailable' };
  if (!await mcpProfileLayoutAllowed(config.repository, options.signal) ||
      !await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
  const output = join(config.repository, leaf);
  try { await lstat(output); return { ok: false, code: 'mcp_destination_exists' }; }
  catch (error) { if (error.code !== 'ENOENT') return { ok: false, code: 'mcp_destination_denied' }; }
  const base = { repository: config.repository, output, mode: 'preview' };
  const settings = { ...options, moduleRoot: artifactDirectory(pin), validator: 'mcp', revision: pin.revision, allowEnv: true, allowClock: true };
  const reviewed = await worker(verified.path, 'mcp-scaffold.kujo', base, settings);
  if (!reviewed.ok) return reviewed;
  if (preview) return { ...reviewed, output_dir: leaf, writes: false };
  if (reviewed.preview_sha256 !== input.preview_sha256) return { ok: false, code: 'mcp_preview_changed' };
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
  options.authorize();
  try { await mkdir(output, { mode: 0o700 }); }
  catch (error) { return { ok: false, code: error.code === 'EEXIST' ? 'mcp_destination_exists' : 'mcp_destination_denied' }; }

  try {
    const result = await worker(verified.path, 'mcp-scaffold.kujo', { ...base, mode: 'generate', preview_sha256: input.preview_sha256 },
      { ...settings, indexWrite: true });
    if (!result.ok) return { ...result, output_dir: leaf, partial_output: true };
    const generated = join(output, 'server');
    const entry = join(generated, 'src', 'server.kujo');
    const manifest = join(generated, 'mcp.manifest.json');
    if (await realpath(entry) !== entry || await realpath(manifest) !== manifest) throw new Error('Generated artifact path changed.');
    const raw = await readBoundedBytes(manifest, 131072, singleLink);
    const tools = JSON.parse(raw).tools;
    if (!Array.isArray(tools) || tools.length === 0) throw new Error('Generated tool inventory missing.');
    const execOptions = { cwd: generated, env: { PATH: safePath, LANG: 'C', KUJO_MODULE_PATH: generated },
      timeout: 10000, maxBuffer: 16384, signal: options.signal };
    options.authorize();
    await exec(verified.path, ['check', entry], execOptions);
    options.authorize();
    await exec(verified.path, ['run', entry, '--interpreter', '--isolated-imports', '--untrusted', '--allow-fs-read', '--', '--self-check'],
      execOptions);
    return { ...result, output_dir: leaf, generated_tools: tools.length, manifest_sha256: sha(raw),
      syntax_checked: true, self_check_passed: true, server_started: false };
  } catch {
    return { ok: false, code: options.signal.aborted ? 'cancelled' : 'mcp_generation_unconfirmed', output_dir: leaf, partial_output: true };
  }
}
