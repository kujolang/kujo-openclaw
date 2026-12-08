import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { artifactDirectory, lock, sha, sourceState, validators } from './platform.mjs';

const safeFile = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/){0,2}[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9]{1,12}){0,3}$/;
const sensitive = /(?:secret|credential|password|token)|\.(?:key|pem|pfx)$/i;

export function filesFrom(document) {
  let input;
  try { input = JSON.parse(document); } catch { return null; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const files = Object.entries(input);
  if (!files.length || files.length > 40) return null;
  const paths = new Set();
  const parents = new Map();
  for (const [path, body] of files) {
    const key = path.toLowerCase();
    if (!safeFile.test(path) || sensitive.test(path) || paths.has(key) ||
        typeof body !== 'string' || Buffer.byteLength(body) > 24000 || body.includes('\0')) return null;
    paths.add(key);
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join('/');
      const normalized = parent.toLowerCase();
      if (parents.has(normalized) && parents.get(normalized) !== parent) return null;
      parents.set(normalized, parent);
    }
  }
  if ([...parents.keys()].some(path => paths.has(path))) return null;
  return files;
}

export async function runProductDocument({ name, tool, input, worker, verified, options }) {
  if (await sourceState(name, validators[name], true) !== 'present') {
    return { ok: false, code: 'validator_unavailable', message: 'Run operator setup with --validators.' };
  }
  const pin = lock.sources[name];
  const run = request => worker(verified.path, name + '.kujo', {
    ...request, tool, card_id: input.card_id, document_sha256: sha(input.document),
  }, { ...options, moduleRoot: artifactDirectory(pin), validator: name, revision: pin.revision,
    allowClock: name === 'tribunal' || name === 'fence', allowEnv: name === 'tribunal', cwd: name === 'fence' ? request.root : undefined });
  if (name === 'kennel' || name === 'foreman') return run({ document: input.document });

  const files = name === 'tribunal' ? [['proposal.md', input.document]] : filesFrom(input.document);
  if (!files || (name === 'howl' && !files.some(([path]) => path === 'howl.json')) ||
      (name === 'fence' && !files.some(([path]) => path === 'fence.toml'))) {
    return { ok: false, code: 'invalid_snapshot', message: 'Supply a bounded JSON map of safe relative filenames to text.' };
  }
  return withProductFiles(files, options.signal, root => run({ root, files: files.map(([path]) => path) }));
}

export async function withProductFiles(files, signal, invoke) {
  signal.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), 'kujo-product-document-'));
  try {
    for (const [path, content] of files) {
      const output = join(root, path);
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      await writeFile(output, content, { mode: 0o600, flag: 'wx' });
    }
    return await invoke(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
