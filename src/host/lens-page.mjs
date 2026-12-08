import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, opendir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { artifactDirectory, lock, plugin, privateDirectory, runtimeUnchanged, safePath, sha,
  sourceState, validators, workspaceUnchanged } from './platform.mjs';
import { readPlan } from './workflows.mjs';
import { readBoundedBytes, singleLink } from './bounded-file.mjs';

const modulePackages = { 'playwright-core': '1.61.1', 'axe-core': '4.11.4' };

export function lensConfigured(config) {
  return Number.isInteger(config.lensPort) && config.lensPort > 1 && config.lensPort <= 65535 &&
    typeof config.lensNodeModules === 'string' && isAbsolute(config.lensNodeModules);
}

function capture(binary, args, settings, signal) {
  return new Promise(resolve => {
    const child = spawn(binary, args, { ...settings, detached: true, stdio: 'ignore' });
    const stop = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch { child.kill('SIGKILL'); }
      }
    };
    const timeout = setTimeout(stop, 35000);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('error', () => {});
    child.once('close', code => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      resolve(code);
    });
  });
}

export async function handleLensPage({ config, request, services, options, approval, verified, runId }) {
  if (!lensConfigured(services)) return { ok: false, code: 'lens_unconfigured' };
  if (!/^[a-f0-9]{64}$/.test(approval ?? '')) return { ok: false, code: 'approval_required' };
  const { url } = request.input;
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9_./-]*)?$/.test(url)) {
    return { ok: false, code: 'lens_origin_denied' };
  }
  if (!URL.canParse(url) || url.includes('..')) return { ok: false, code: 'lens_origin_denied' };
  const target = new URL(url);
  if (target.origin !== new URL('http://127.0.0.1:' + services.lensPort).origin) {
    return { ok: false, code: 'lens_origin_denied' };
  }
  const pin = lock.sources.lens;
  if (await sourceState('lens', validators.lens, true) !== 'present') return { ok: false, code: 'dependency_unavailable' };
  const modules = services.lensNodeModules;
  try {
    if (await realpath(modules) !== modules) throw new Error('Untrusted Node modules directory.');
    for (const [name, version] of Object.entries(modulePackages)) {
      const file = join(modules, name, 'package.json');
      if (await realpath(file) !== file || JSON.parse(await readPlan(file, false, 16384)).version !== version) {
        throw new Error('Lens dependency revision mismatch.');
      }
    }
  } catch { return { ok: false, code: 'lens_browser_dependencies_unavailable' }; }
  const browsers = process.env.KUJO_OPENCLAW_LENS_BROWSERS;
  if (!browsers || !isAbsolute(browsers)) return { ok: false, code: 'lens_browser_dependencies_unavailable' };
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
  const root = await privateDirectory(join(config.state, 'lens-runs'), true);
  let count = 0;
  for await (const _entry of await opendir(root)) {
    if (++count >= 128) return { ok: false, code: 'lens_capacity' };
  }
  const run = join(root, runId);
  options.authorize();
  await mkdir(run, { mode: 0o700 });
  const scratch = await mkdtemp(join(config.state, 'home', 'lens-'));
  try {
    const bin = join(scratch, 'bin');
    const report = join(run, 'report');
    const emptyConfig = join(scratch, 'lens.toml');
    await mkdir(bin, { mode: 0o700 });
    await symlink(await realpath(process.execPath), join(bin, 'node'));
    await writeFile(emptyConfig, '', { mode: 0o600, flag: 'wx' });
    const source = artifactDirectory(pin);
    const preload = join(plugin, 'src', 'host', 'lens-origin.cjs');
    const argv = ['run', join(source, 'lens.kujo'), '--interpreter', '--isolated-imports', '--untrusted',
      '--allow-process-exec', '--allow-fs-read', '--allow-fs-write', '--allow-env-read', '--allow-clock', '--allow-random',
      '--', 'check', target.href, '--quick', '--out', report, '--config', emptyConfig, '--timeout', '12'];
    options.authorize();
    const exit = await capture(verified.path, argv, { cwd: source,
      env: { PATH: bin + ':' + safePath, LANG: 'C', HOME: scratch, TMPDIR: scratch, KUJO_MODULE_PATH: source, NODE_PATH: modules,
        NODE_OPTIONS: '--require=' + JSON.stringify(preload), KUJO_OPENCLAW_LENS_PORT: String(services.lensPort),
        PLAYWRIGHT_BROWSERS_PATH: browsers },
    }, options.signal);
    if (options.signal.aborted) return { ok: false, code: 'cancelled', run_id: runId };
    const file = join(report, 'lens-report.json');
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576 || await realpath(file) !== file) throw new Error('Missing bounded Lens report.');
    const raw = await readBoundedBytes(file, 1048576, singleLink);
    const evidence = JSON.parse(raw);
    const allowed = ['PASS', 'FAIL', 'WARN'];
    const screenshots = await readdir(join(report, 'screenshots'), { withFileTypes: true });
    if (![0, 1].includes(exit) || !screenshots.some(item => item.isFile() && item.name.endsWith('.png')) ||
        !Array.isArray(evidence.findings) || !allowed.includes(evidence.status)) {
      throw new Error('Unexpected Lens report.');
    }
    const result = { ok: true, run_id: runId, page_status: evidence.status, findings: evidence.findings.length,
      report_sha256: sha(raw), upstream_revision: pin.revision };
    await writeFile(join(run, 'admission.json'), JSON.stringify({ ...result, context: request.context, approval_sha256: approval }),
      { mode: 0o600, flag: 'wx' });
    return result;
  } catch {
    return { ok: false, code: options.signal.aborted ? 'cancelled' : 'lens_page_unconfirmed', run_id: runId };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
