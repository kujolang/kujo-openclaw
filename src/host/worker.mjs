import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { plugin, safePath } from './platform.mjs';

const responseDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function runWorker(binary, entry, request, { signal, moduleRoot, validator, revision, canonicalEntry, authorize, timeout = 38000, maxOutput = 65536, settleOnAbort = false, workflowWrite = false, ledgerWrite = false, allowClock = false, indexWrite = false, artifactWrite = false, allowEnv = false, gitHome, cwd = plugin } = {}) {
  if (signal?.aborted) return Promise.resolve({ ok: false, code: 'cancelled' });
  const path = canonicalEntry ? join(moduleRoot, canonicalEntry) : join(plugin, 'src', 'kujo', entry);
  const argv = ['run', path, '--interpreter', '--isolated-imports',
    '--untrusted', '--allow-fs-read'];
  if (gitHome || artifactWrite) argv.push('--allow-process-exec');
  if (allowClock) argv.push('--allow-clock');
  if (allowEnv) argv.push('--allow-env-read');
  if (artifactWrite) argv.push('--allow-fs-write', '--allow-fs-delete', '--allow-clock', '--allow-random', '--allow-env-read');
  if (indexWrite) argv.push('--allow-fs-write');
  if (ledgerWrite === 'finish') argv.push('--allow-fs-delete');
  if (workflowWrite || ledgerWrite) argv.push('--allow-fs-write', '--allow-clock', '--allow-env-read', '--allow-random');
  if (moduleRoot && !validator && !workflowWrite) argv.push('--allow-fs-write', '--allow-clock', '--allow-process-exec', '--allow-env-read');
  const payload = JSON.stringify(validator ? { ...request, revision } : request);
  if (!payload || Buffer.byteLength(payload) > 262144) {
    return Promise.resolve({ ok: false, code: 'request_limit' });
  }
  authorize?.();
  return new Promise(resolve => {
    const child = spawn(binary, argv, {
      cwd,
      env: { PATH: safePath, LANG: 'C', ...(artifactWrite ? {
        HOME: cwd, GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
      } : {}), ...(gitHome ? {
        HOME: gitHome, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
      } : {}), ...(workflowWrite ? { DISPATCH_ALLOW_ANY_OUTPUT_ROOT: 'true' } : {}), ...(moduleRoot ? { KUJO_MODULE_PATH: moduleRoot } : {}) },
      stdio: ['pipe', 'pipe', 'ignore'], detached: true,
    });
    const chunks = [];
    let bytes = 0;
    let failure;
    function stop(code) {
      failure ??= code;
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
    const abort = () => {
      if (settleOnAbort) failure ??= 'cancelled';
      else stop('cancelled');
    };
    const timer = setTimeout(() => stop('deadline_exceeded'), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', chunk => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxOutput) stop('output_limit');
      else chunks.push(chunk);
    });
    child.on('error', () => { failure ??= 'runtime_start_failed'; });
    child.stdin.on('error', () => {});
    child.once('close', status => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (!failure && status === 0) {
        try {
          const output = responseDecoder.decode(Buffer.concat(chunks));
          // The pinned Spec module runs its standalone CLI on import. Only its fixed no-args preamble is accepted.
          const preamble = '{"valid": false, "errors": ["No --json <file> argument provided"]}\n';
          if (validator === 'spec' && !output.startsWith(preamble)) throw new Error('Spec import preamble changed');
          const result = JSON.parse(validator === 'spec' ? output.slice(preamble.length) : output);
          if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Expected a structured result');
          return resolve(result);
        }
        catch { failure = 'invalid_result'; }
      }
      return resolve({ ok: false, code: failure ?? 'worker_failed',
        message: 'The worker returned no confirmed result. Check the invocation receipt before retrying.' });
    });
    child.stdin.end(payload);
  });
}
