import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const singleLink = stat => stat.nlink === 1n;

export function privateRecord(stat) {
  return singleLink(stat) && stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n);
}

export async function readBoundedBytes(path, limit, accept = () => true) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit) || !accept(before)) {
      throw new Error('Expected a bounded regular file with the required ownership and permissions.');
    }
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset !== Number(before.size) || after.size !== before.size || after.ctimeNs !== before.ctimeNs ||
        !accept(after)) {
      throw new Error('File changed during bounded read.');
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}
