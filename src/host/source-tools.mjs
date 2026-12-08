import { execFile } from 'node:child_process';
import { link, lstat, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { lock, runtimeUnchanged, safePath, sha, verifiedFile, workspaceUnchanged } from './platform.mjs';

const exec = promisify(execFile);
const commands = new Set(['check', 'lint', 'format', 'diagnostics', 'complete']);
const severities = new Set(['error', 'warning', 'info', 'hint']);

export async function inspectSource(binary, { operation, document, line, column }, signal) {
  if (!commands.has(operation)) return { ok: false, code: 'invalid_operation' };
  const editor = operation === 'diagnostics' || operation === 'complete';
  if (editor && /\b(?:from|import)\b/u.test(document)) return { ok: false, code: 'editor_import_denied' };
  if (operation === 'complete' && [line, column].some(value => !Number.isInteger(value) || value < 1 || value > 24001)) {
    return { ok: false, code: 'invalid_position' };
  }
  signal.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), 'kujo-inline-source-'));
  try {
    const file = join(root, 'input.kujo');
    await writeFile(file, document, { mode: 0o600, flag: 'wx' });
    const common = { ok: true, operation, document_sha256: sha(document), runtime: lock.runtime_version, source_executed: false };
    const run = (command, args = []) => exec(binary, [command, '--json', file, ...args], {
      cwd: root, signal, timeout: 10000, maxBuffer: 262144, env: { PATH: safePath, LANG: 'C', HOME: root },
    }).catch(error => {
      if (error.code !== 3 && error.code !== 4) throw error;
      return { stdout: error.stdout, code: error.code };
    });
    if (editor) {
      const completing = operation === 'complete';
      const args = completing ? ['--line', String(line), '--column', String(column)] : [];
      const report = JSON.parse((await run(completing ? 'lsp-complete' : 'lsp-diagnostics', args)).stdout);
      if (!Array.isArray(report)) throw new Error('Unexpected language service report');
      if (completing) {
        const items = report.filter(({ label, kind }) => /^[A-Za-z_][A-Za-z0-9_]{0,119}$/.test(label) &&
          typeof kind === 'string' && /^[a-z_-]{1,24}$/.test(kind)).slice(0, 25).map(({ label, kind }) => ({ label, kind }));
        return { ...common, items, truncated: report.length > items.length };
      }
      const findings = report.slice(0, 25).map(({ code, line, column, severity }) => {
        if (!/^KUJO[A-Z0-9]{1,32}$/.test(code) || !Number.isInteger(line) || !Number.isInteger(column) ||
            !severities.has(severity)) throw new Error('Unexpected language service diagnostic');
        return { code, line, column, severity };
      });
      return { ...common, findings, finding_count: report.length };
    }
    if (operation !== 'format') {
      const checked = await run('check');
      if (checked.code !== undefined) return { ...common, valid: false };
      const report = JSON.parse(checked.stdout);
      if (report.command !== 'check' || report.status !== 'ok' ||
          !Number.isInteger(report.statement_count) || !Number.isInteger(report.bytecode_instruction_count)) {
        throw new Error('Unexpected check response');
      }
      if (operation === 'check') return { ...common, valid: true,
        statements: report.statement_count, instructions: report.bytecode_instruction_count };
      const lint = JSON.parse((await run('lint')).stdout);
      if (!Array.isArray(lint)) throw new Error('Unexpected lint response');
      const findings = lint.slice(0, 25).map(({ rule_id, line, column, severity }) => {
        if (!/^[a-z0-9_-]{1,64}$/i.test(rule_id) || !Number.isInteger(line) || !Number.isInteger(column) ||
            !severities.has(severity)) throw new Error('Unexpected lint finding');
        return { rule_id, line, column, severity };
      });
      return { ...common, valid: true, findings, finding_count: lint.length };
    }
    const report = JSON.parse((await run('format')).stdout);
    if (report.command !== 'format' || report.status !== 'preview' || typeof report.changed !== 'boolean' ||
        typeof report.formatted_source !== 'string' || Buffer.byteLength(report.formatted_source) > 100000) {
      throw new Error('Unexpected formatting response');
    }
    return { ...common, changed: report.changed, formatted_source: report.formatted_source };
  } catch {
    return { ok: false, code: signal.aborted ? 'cancelled' : 'source_result_unconfirmed' };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readFormatInput(path, size, expectedDigest) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== size) return null;
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== size || sha(buffer) !== expectedDigest) return null;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } finally {
    await handle.close();
  }
}

const formatPath = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}\.kujo$/;

export async function formatWorkspaceSource({ config, input, options, approval, verified }) {
  if (typeof approval !== 'string' || !/^[0-9a-f]{64}$/.test(approval)) return { ok: false, code: 'approval_required' };
  const { file, source_sha256 } = input;
  if (typeof file !== 'string' || !formatPath.test(file) || !/^[0-9a-f]{64}$/.test(source_sha256 ?? '')) {
    return { ok: false, code: 'source_path_denied' };
  }
  const destination = join(config.repository, file);
  const before = await lstat(destination, { bigint: true }).catch(() => null);
  const allowed = info => info.uid === BigInt(process.getuid()) && info.nlink === 1n &&
    info.ino === before.ino && info.dev === before.dev && info.mtimeNs === before.mtimeNs && info.ctimeNs === before.ctimeNs;
  if (!before?.isFile() || before.size < 1n || before.size > 24000n ||
      (before.mode & 0o7022n) !== 0n || !await verifiedFile(destination, Number(before.size), source_sha256, allowed)) {
    return { ok: false, code: 'source_changed' };
  }
  // Sample the exact bytes for the formatter from a no-follow, bounded descriptor.
  if (!await runtimeUnchanged(verified) || !await workspaceUnchanged(config)) return { ok: false, code: 'authority_changed' };
  options.authorize();
  const source = await readFormatInput(destination, Number(before.size), source_sha256);
  if (source === null) return { ok: false, code: 'source_changed' };
  const formatted = await inspectSource(verified.path, { operation: 'format', document: source }, options.signal);
  if (!formatted.ok) return { ok: false, code: formatted.code };
  const result = { ok: true, file, changed: formatted.changed, source_sha256,
    formatted_sha256: sha(formatted.formatted_source), source_executed: false };
  if (!formatted.changed) return result;
  options.authorize();
  const scratch = await mkdtemp(join(config.repository, '.kujo-openclaw-format-'));
  const staged = join(scratch, 'formatted');
  const backup = join(scratch, 'original');
  let displaced = false;
  try {
    const output = await open(staged, 'wx', 0o600);
    try {
      await output.writeFile(formatted.formatted_source);
      await output.chmod(Number(before.mode & 0o777n));
      await output.sync();
    } finally {
      await output.close();
    }
    if (!await runtimeUnchanged(verified) || !await workspaceUnchanged(config) ||
        !await verifiedFile(destination, Number(before.size), source_sha256, allowed)) {
      return { ok: false, code: 'source_changed' };
    }
    options.authorize();
    await rename(destination, backup);
    displaced = true;
    const recovery = { original_backup: backup.slice(config.repository.length + 1), inspection_required: true };
    const isReviewed = info => info.uid === before.uid && info.ino === before.ino && info.dev === before.dev &&
      info.nlink === 1n && info.mode === before.mode && info.mtimeNs === before.mtimeNs;
    try {
      if (!await verifiedFile(backup, Number(before.size), source_sha256, isReviewed)) {
        await link(backup, destination);
        displaced = false;
        return { ok: false, code: 'source_changed' };
      }
      options.authorize();
      // The destination must still be vacant. Keep the displaced inode for recovery.
      await link(staged, destination);
      return { ...result, original_backup: recovery.original_backup };
    } catch {
      try {
        await link(backup, destination);
        displaced = false;
        return { ok: false, code: 'source_changed' };
      } catch {
        return { ok: false, code: 'source_recovery_required', ...recovery };
      }
    }
  } finally {
    await rm(displaced ? staged : scratch, { recursive: true, force: true }).catch(() => {});
  }
}
