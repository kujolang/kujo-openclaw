import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { privateDirectory, sha } from './platform.mjs';
import { readPlan } from './workflows.mjs';

export const supportedFactories = ['software-factory', 'webops-factory', 'publishing-house-factory', 'product-launch-factory', 'videoops-factory'];

export async function localExport(path) {
  const root = await realpath(path);
  const stat = await lstat(root, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n)) {
    throw new Error('Use an operator-owned local export directory.');
  }
  return { export_root: root, identity: `${stat.dev}:${stat.ino}` };
}

export async function factoryRequest(config, input) {
  const parent = await privateDirectory(join(config.state, 'factory-exports'));
  const directory = await privateDirectory(join(parent, sha(config.workspace_identity)));
  const record = JSON.parse(await readPlan(join(directory, input.export_id + '.json')));
  const resolved = typeof record.export_root === 'string' ? await localExport(record.export_root) : null;
  if (record.factory_id !== input.factory_id || typeof record.export_root !== 'string' ||
      !/^[0-9a-f]{64}$/.test(record.manifest_sha256) ||
      resolved?.export_root !== record.export_root || resolved.identity !== record.identity) {
    throw new Error('Factory export approval no longer matches the operator binding.');
  }
  return record;
}

export async function factoryReadAllowed(config, policy, target) {
  if (!policy?.workspaceOnly) return true;
  const roots = [config.repository, ...(policy.readOnlyRoots ?? [])];
  for (const requested of roots) {
    if (typeof requested !== 'string' || !isAbsolute(requested)) continue;
    const root = await realpath(requested).catch(() => null);
    if (!root) continue;
    const path = relative(root, target);
    if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) return true;
  }
  return false;
}
