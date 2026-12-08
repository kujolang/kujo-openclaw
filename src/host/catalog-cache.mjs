import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { sha } from './platform.mjs';

const maxEntries = 64;
const maxBytes = 262144;

async function catalogIdentity(root, manifest) {
  try {
    const directories = ['', 'src', 'src/kujo', 'manifests'];
    const files = ['src/kujo/metadata.kujo', 'src/kujo/catalog.kujo', 'manifests/' + manifest];
    const stats = await Promise.all([...directories, ...files].map(path => lstat(join(root, path), { bigint: true })));
    if (!stats.slice(0, directories.length).every(stat => stat.isDirectory()) ||
        !stats.slice(directories.length).every(stat => stat.isFile())) return null;
    return stats.map(stat => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')).join('|');
  } catch {
    return null;
  }
}

export function createCatalogReader(root) {
  const entries = new Map();
  let bytes = 0;

  function remove(key) {
    const entry = entries.get(key);
    if (entry) bytes -= entry.size;
    entries.delete(key);
  }

  return {
    async read(runtime, request, options, worker) {
      const manifest = request.tool === 'kujo_inspect' ? 'capabilities.json' : 'catalog-index.json';
      const key = sha(JSON.stringify([request.tool, Object.entries(request.input).sort(([a], [b]) => a.localeCompare(b))]));
      const identity = await catalogIdentity(root, manifest);
      if (options.signal.aborted) return { ok: false, code: 'cancelled' };
      const entry = entries.get(key);
      if (entry && identity && entry.identity === identity && entry.runtime === runtime.identity) {
        entries.delete(key);
        entries.set(key, entry);
        return JSON.parse(entry.body);
      }
      remove(key);
      const result = await worker(runtime.path, 'metadata.kujo', request, options);
      if (result.ok !== true || !identity || options.signal.aborted ||
          identity !== await catalogIdentity(root, manifest) || options.signal.aborted) return result;
      const body = JSON.stringify(result);
      const size = Buffer.byteLength(body);
      if (size <= maxBytes) {
        remove(key);
        while (entries.size >= maxEntries || bytes + size > maxBytes) remove(entries.keys().next().value);
        entries.set(key, { size, body, identity, runtime: runtime.identity });
        bytes += size;
      }
      return result;
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
  };
}
