import { randomUUID } from 'node:crypto';
import { link, lstat, mkdtemp, opendir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  artifactDirectory, lock, privateDirectory, runtimeUnchanged, sha, sourceState, validators, verifiedFile, workspaceUnchanged,
} from './platform.mjs';
import { filesFrom, withProductFiles } from './product-documents.mjs';

const maxBytes = 2097152;
const unavailable = { ok: false, code: 'rag_index_unavailable' };
const documentName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(txt|md)$/;

export async function handleRag({ worker, verified, config, request, options, approval }) {
  const { input, tool, context } = request;
  const writing = tool === 'kujo_rag_ingest';
  if (writing && (typeof approval !== 'string' || !/^[0-9a-f]{64}$/.test(approval))) {
    return { ok: false, code: 'approval_required' };
  }
  const files = writing ? filesFrom(input.document) : null;
  if (writing && (!files || files.length > 16 || files.some(([name, body]) => !documentName.test(name) || !body.trim()))) {
    return { ok: false, code: 'invalid_corpus' };
  }
  if (!writing && (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.index_id) ||
      !/^[0-9a-f]{64}$/.test(input.index_sha256))) return unavailable;
  if (await sourceState('rag', validators.rag, true) !== 'present') {
    return { ok: false, code: 'dependency_unavailable', message: 'Run operator setup with --validators.' };
  }
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) {
    return { ok: false, code: 'authority_changed' };
  }
  options.authorize();
  const outer = join(config.state, 'rag');
  const scope = join(outer, sha(JSON.stringify([config.workspace_identity, context.agent, context.session])));
  try {
    await privateDirectory(outer, writing);
    await privateDirectory(scope, writing);
  } catch { return unavailable; }

  const pin = lock.sources.rag;
  const startup = { ...options, moduleRoot: artifactDirectory(pin), validator: 'rag', revision: pin.revision, allowClock: true };
  if (!writing) {
    const file = join(scope, input.index_id + '.json');
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > maxBytes ||
        !await verifiedFile(file, stat.size, input.index_sha256)) return unavailable;
    return worker(verified.path, 'rag.kujo', { tool, file, question: input.question, limit: input.limit ?? 5 }, startup);
  }

  let count = 0;
  for await (const row of await opendir(scope)) {
    if (row.name.endsWith('.json') && ++count >= 31) return { ok: false, code: 'rag_capacity' };
  }
  const staging = await mkdtemp(join(scope, '.ingest-'));
  try {
    const file = join(staging, 'index.json');
    const result = await withProductFiles(files, options.signal, root => worker(verified.path, 'rag.kujo', {
      tool, file, root, files: files.map(([name]) => name), approval, context,
    }, { ...startup, indexWrite: true }));
    if (!result.ok) return result;
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes ||
        !await verifiedFile(file, stat.size, result.index_sha256)) {
      return { ok: false, code: 'rag_index_unconfirmed' };
    }
    if (!await workspaceUnchanged(config)) return { ok: false, code: 'authority_changed' };
    options.authorize();
    const index_id = randomUUID();
    await link(file, join(scope, index_id + '.json'));
    return { ...result, index_id, corpus_sha256: sha(input.document) };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
