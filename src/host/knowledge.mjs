import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { artifactDirectory, lock, plugin, privateDirectory, runtimeUnchanged, safePath, sha,
  sourceState, validators, workspaceUnchanged } from './platform.mjs';
import { readPlan } from './workflows.mjs';

const exec = promisify(execFile);
const slug = /^[a-z][a-z0-9_-]{0,29}$/;
const documentRoot = /^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}\/){0,4}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const reserved = /(?:node_modules|kennel_packages|secret|credential|password|token)/i;
const mutation = new Set(['kujo_knowledge_index', 'kujo_knowledge_recover']);

export const knowledgePathAllowed = value => typeof value === 'string' && documentRoot.test(value) && !reserved.test(value);

async function optional(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function verifyStorage(root, name, paths, writing, recovering) {
  const repo = await optional(root);
  if (repo && (!repo.isDirectory() || repo.uid !== process.getuid() || (repo.mode & 0o022))) {
    throw new Error('Unsafe checkout knowledge root.');
  }
  const knowledge = join(root, 'knowledge');
  if (await optional(knowledge) || writing) await privateDirectory(knowledge, writing);
  const destination = join(knowledge, name);
  for (const [path, maximum] of [[join(destination, 'manifest.json'), 1048576], [destination + '.install-lock', 16384]]) {
    const info = await optional(path);
    if (info && (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || info.size > maximum)) {
      throw new Error('Unsafe managed knowledge record.');
    }
  }
  const state = await optional(destination);
  if (state && !state.isDirectory()) throw new Error('Unsafe managed index.');
  if (state && !recovering) {
    const manifest = JSON.parse(await readPlan(join(destination, 'manifest.json'), false, 1048576));
    if (!paths.includes(manifest.path)) throw new Error('Stored corpus is outside the current operator policy.');
  }
}

export async function handleKnowledge({ config, request, services, options, approval, verified }) {
  const { input, tool, context } = request;
  const paths = (Array.isArray(services.knowledgePaths) ? services.knowledgePaths : []).filter(knowledgePathAllowed);
  if (paths.length === 0) return { ok: false, code: 'knowledge_unconfigured' };
  const name = input.name ?? 'default';
  if (!slug.test(name)) return { ok: false, code: 'knowledge_name_invalid' };
  const writing = mutation.has(tool);
  if (writing && !/^[a-f0-9]{64}$/.test(approval ?? '')) return { ok: false, code: 'approval_required' };
  const corpus = input.path ?? paths[0];
  if (!paths.includes(corpus)) return { ok: false, code: 'knowledge_corpus_denied' };
  const dependencies = await Promise.all(['opencode', 'rag'].map(pin => sourceState(pin, validators[pin], true)));
  if (dependencies.some(state => state !== 'present')) return { ok: false, code: 'dependency_unavailable' };
  if (!await workspaceUnchanged(config) || !await runtimeUnchanged(verified)) return { ok: false, code: 'authority_changed' };
  options.authorize();
  const privateName = 'oc-' + sha(JSON.stringify([context.agent, context.session])).slice(0, 24) + '-' + name;
  try {
    const storage = join(config.repository, '.kujo');
    await verifyStorage(storage, privateName, paths, tool === 'kujo_knowledge_index', tool === 'kujo_knowledge_recover');
  } catch {
    return { ok: false, code: 'knowledge_storage_denied' };
  }
  const source = artifactDirectory(lock.sources.opencode);
  const rag = { path: artifactDirectory(lock.sources.rag), commit: lock.sources.rag.revision };
  options.authorize();
  const pending = exec(process.execPath, [join(plugin, 'src', 'host', 'knowledge-worker.mjs')], {
    cwd: config.state, env: { PATH: safePath, LANG: 'C', HOME: join(config.state, 'home') },
    signal: options.signal, timeout: 85000, maxBuffer: 131072,
  });
  pending.child.stdin.on('error', () => {});
  pending.child.stdin.end(JSON.stringify({ source, project: config.repository, config: { kujo_bin: verified.path, sources: { rag } },
    tool, input: { ...input, path: corpus, name: privateName }, name }));
  try {
    const result = JSON.parse((await pending).stdout);
    return { ...result, ...(writing && result.ok ? { approval_sha256: approval } : {}) };
  } catch {
    return { ok: false, code: options.signal.aborted ? 'cancelled' : 'knowledge_unconfirmed' };
  }
}
