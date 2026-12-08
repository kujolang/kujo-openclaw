import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, statfs } from 'node:fs/promises';
import { join } from 'node:path';

const maxCachedFiles = 8192;
const maxCachedTrees = 64;
// Only reuse timestamps on known local filesystems. Unknown or network filesystems rehash.
const localFilesystems = process.platform === 'darwin' ? new Set([26n]) : new Set([
  0xef53n, 0x58465342n, 0x9123683en, 0x01021994n,
]); // APFS on macOS; ext, XFS, Btrfs and tmpfs on Linux.
const verifiedTrees = new Map();
let cachedFiles = 0;

function forget(root) {
  const previous = verifiedTrees.get(root);
  if (previous) cachedFiles -= previous.files.size;
  verifiedTrees.delete(root);
}

function remember(root, pin, files) {
  forget(root);
  while (verifiedTrees.size >= maxCachedTrees || cachedFiles + files.size > maxCachedFiles) forget(verifiedTrees.keys().next().value);
  verifiedTrees.set(root, { digest: pin.tree_sha256, files });
  cachedFiles += files.size;
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.gid, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function digestFile(path, maxBytes) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) throw new Error('Unpinned source size or file type');
    const hash = createHash('sha256');
    const size = Number(before.size);
    const buffer = Buffer.alloc(Math.min(size, 32768));
    let bytes = 0;
    while (bytes < size) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - bytes));
      if (bytesRead === 0) throw new Error('Source changed during verification');
      bytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await fd.stat({ bigint: true });
    const identity = fingerprint(before);
    if (fingerprint(after) !== identity) {
      throw new Error('Source changed during verification');
    }
    return { digest: hash.digest('hex'), bytes, identity, changed: before.ctimeNs, device: before.dev };
  } finally {
    await fd.close();
  }
}

async function computeTree(root, pin, previous, cacheBefore, device) {
  const files = [];
  const records = new Map();
  let unchanged = Boolean(previous);
  let entries = 0;
  let bytes = 0;
  const pending = [[root, '']];
  try {
    while (pending.length) {
      const [folder, prefix] = pending.pop();
      if (!(await lstat(folder)).isDirectory()) return false;
      for await (const entry of await opendir(folder, { encoding: 'utf8', bufferSize: 64 })) {
        if (++entries > pin.tree_files * 4 || entry.name.includes('\ufffd')) return false;
        const path = join(folder, entry.name);
        const relative = prefix + entry.name;
        if (entry.isDirectory()) pending.push([path, relative + '/']);
        else {
          if (!entry.isFile() || files.length >= pin.tree_files) return false;
          files.push({ name: relative, path });
        }
      }
    }
    if (files.length !== pin.tree_files) return false;
    // Limit file descriptors and read buffers even when several trees are checked in parallel.
    for (let start = 0; start < files.length; start += 4) {
      const batch = files.slice(start, start + 4);
      const remaining = pin.tree_bytes - bytes;
      const results = await Promise.allSettled(batch.map(async ({ name, path }) => {
        const cached = previous?.get(name);
        if (cached && cached.device === device && cached.changed < cacheBefore) {
          const stat = await lstat(path, { bigint: true });
          if (stat.isFile() && fingerprint(stat) === cached.identity) return cached;
        }
        return digestFile(path, remaining);
      }));
      for (const [index, result] of results.entries()) {
        if (result.status !== 'fulfilled') return false;
        bytes += result.value.bytes;
        if (bytes > pin.tree_bytes) return false;
        const { name } = batch[index];
        records.set(name, result.value);
        if (previous?.get(name) !== result.value) unchanged = false;
      }
    }
  } catch {
    return false;
  }
  if (bytes !== pin.tree_bytes) return false;
  if (unchanged && previous.size === records.size) return previous;
  const tree = createHash('sha256');
  const names = [...records.keys()].map(name => ({ name, encoded: Buffer.from(name) }));
  names.sort((a, b) => Buffer.compare(a.encoded, b.encoded));
  for (const { name, encoded } of names) tree.update(encoded).update('\0' + records.get(name).digest + '\n');
  return tree.digest('hex') === pin.tree_sha256 ? records : false;
}

export async function verifySourceTree(root, pin, { reuse = false } = {}) {
  let device;
  if (reuse && pin.tree_files <= maxCachedFiles) {
    try {
      const [fs, stat] = await Promise.all([statfs(root, { bigint: true }), lstat(root, { bigint: true })]);
      if (stat.isDirectory() && localFilesystems.has(fs.type)) device = stat.dev;
    } catch {
      // computeTree applies the same verification and error behavior without a cache.
    }
  }
  const previous = device === undefined ? undefined : verifiedTrees.get(root);
  // Avoid reusing ctime values while coarse clocks could still report the same tick.
  const cacheBefore = BigInt(Date.now() - 2000) * 1000000n;
  const records = await computeTree(root, pin, previous?.digest === pin.tree_sha256 ? previous.files : undefined, cacheBefore, device);
  if (reuse) {
    if (device !== undefined && records) remember(root, pin, records);
    else forget(root);
  }
  return Boolean(records);
}
