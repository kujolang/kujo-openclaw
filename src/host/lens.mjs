import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { artifactDirectory, lock, safePath, sha, sourceState, validators } from './platform.mjs';

const exec = promisify(execFile);
const exitCodes = new Set([1, 2]);

export async function validateLensFlow(binary, document, signal) {
  if (await sourceState('lens', validators.lens, true) !== 'present') {
    return { ok: false, code: 'validator_unavailable', message: 'Run operator setup with --validators.' };
  }
  signal.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), 'kujo-lens-flow-'));
  try {
    const input = join(root, 'flow.json');
    await writeFile(input, document, { mode: 0o600, flag: 'wx' });
    const pin = lock.sources.lens;
    const identity = { document_sha256: sha(document), revision: pin.revision, browser_executed: false };
    const argv = ['run', join(artifactDirectory(pin), validators.lens), '--interpreter', '--isolated-imports',
      '--untrusted', '--allow-fs-read', '--', 'flow', input, '--validate', '--json'];
    const result = await exec(binary, argv, {
      cwd: root, signal, timeout: 10000, maxBuffer: 131072, env: { PATH: safePath, LANG: 'C', HOME: root },
    }).catch(error => {
      if (!exitCodes.has(error.code)) throw error;
      return { stdout: error.stdout, code: error.code };
    });
    if (result.code === 2 && result.stdout.startsWith('Lens failed: ')) {
      return { ok: true, valid: false, phase: 'document', ...identity };
    }
    const report = JSON.parse(result.stdout);
    if (report.command !== 'flow-validate' || report.valid !== (result.code === undefined) ||
        !Number.isInteger(report.step_count) || !Number.isInteger(report.problem_count) ||
        report.step_count < 1 || report.step_count > 200 || report.problem_count < 0 ||
        report.problem_count > report.step_count || report.valid !== (report.problem_count === 0)) {
      throw new Error('Unexpected Lens report');
    }
    return { ok: true, valid: report.valid, phase: 'steps', steps: report.step_count, problems: report.problem_count, ...identity };
  } catch {
    return { ok: false, code: signal.aborted ? 'cancelled' : 'lens_validation_unconfirmed' };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
