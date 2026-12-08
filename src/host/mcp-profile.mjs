import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';

// These directories are listed once by the pinned MCP scanner, without recursion.
const ignored = new Set(['.git', '.mcp', 'node_modules', 'vendor', 'build', 'dist', 'target', 'coverage',
  '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.cache', 'kennel_packages']);

const totalEntryLimit = 16000;

export async function mcpProfileLayoutAllowed(root, signal, maxEntries = totalEntryLimit) {
  const entryLimit = Math.min(totalEntryLimit, maxEntries);
  try {
    const manifest = await lstat(join(root, 'package.json')).catch(cause => {
      if (cause.code === 'ENOENT') return null;
      throw cause;
    });
    if (manifest && (!manifest.isFile() || manifest.nlink !== 1 || manifest.size > 1048576)) return false;
    const pending = [{ path: root, depth: 0, descend: true }];
    let total = 0;
    async function inspect({ path, depth, descend }) {
      signal.throwIfAborted();
      if (!(await lstat(path)).isDirectory()) return false;
      let entries = 0;
      for await (const entry of await opendir(path, { bufferSize: 128 })) {
        signal.throwIfAborted();
        if (++entries > 8000 || ++total > entryLimit) return false;
        if (descend && entry.isDirectory()) {
          const nested = depth < 8 && !ignored.has(entry.name);
          pending.push({ path: join(path, entry.name), depth: depth + 1, descend: nested });
        }
      }
      return true;
    }
    // Bound open directory handles while overlapping independent filesystem reads.
    let offset = 0;
    while (offset < pending.length) {
      const batch = pending.slice(offset, offset + 8);
      const checks = await Promise.allSettled(batch.map(inspect));
      if (checks.some(check => check.status !== 'fulfilled' || !check.value)) return false;
      offset += batch.length;
    }
    return true;
  } catch {
    return false;
  }
}
