import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateRecord, readBoundedBytes } from './bounded-file.mjs';
import { verifySourceTree } from './source-integrity.mjs';

export const plugin = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
export const version = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8')).version;
export const lock = JSON.parse(readFileSync(join(plugin, 'manifests/dependencies.json'), 'utf8'));
export const target = `${process.platform === 'darwin' ? 'macos' : process.platform}-${process.arch}`;
export const base = process.env.KUJO_OPENCLAW_STATE || join(homedir(), '.local', 'share', 'kujo-openclaw');
export const sourceEntries = {
  ability: 'packs/repository_review/runtime.kujo',
  patchbrief: 'patchbrief.kujo',
  changebucket: 'changebucket.kujo',
  shipcheck: 'shipcheck.kujo',
};
export const validators = {
  spec: 'src/validate.kujo',
  dispatch: 'src/workflows/loader.kujo',
  eval: 'src/checks.kujo',
  workcell: 'src/domain/definition.kujo',
  redact: 'src/detect.kujo',
  mcp: 'src/make/schemas.kujo',
  dossier: 'src/domain.kujo',
  versionseal: 'src/domain.kujo',
  runledger: 'src/storage.kujo',
  casefile: 'casefile.kujo',
  scent: 'scent.kujo',
  scout: 'scout.kujo',
  watchdog: 'telemetry_native_adapter.kujo',
  lens: 'lens.kujo',
  packwrite: 'src/validate.kujo',
  howl: 'src/manifest.kujo',
  kennel: 'src/validator.kujo',
  rag: 'src/vector_store.kujo',
  concord: 'src/snapshot.kujo',
  foreman: 'src/engine.kujo',
  fence: 'src/analyze.kujo',
  tribunal: 'src/tribunal.kujo',
  opencode: 'lib/starters.mjs',
  'agents-sdk': 'examples/examples_smoke_runner.kujo',
  'starter-crud': 'main.kujo',
  'starter-mcp': 'server.kujo',
};
export const safePath = '/usr/bin:/bin:/usr/sbin:/sbin';
export const sha = data => createHash('sha256').update(data).digest('hex');

export async function verifiedFile(file, bytes, digest, accept = () => true) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(bytes) || !accept(before)) return null;
    const hash = createHash('sha256');
    let read = 0;
    const stream = fd.createReadStream({ autoClose: false, start: 0, end: bytes - 1, highWaterMark: 262144 });
    for await (const chunk of stream) {
      read += chunk.length;
      hash.update(chunk);
    }
    const after = await fd.stat({ bigint: true });
    return read === bytes && fileIdentity(before) === fileIdentity(after) && hash.digest('hex') === digest
      ? after : null;
  } finally {
    await fd.close();
  }
}

export async function privateDirectory(path, create = false) {
  if (!isAbsolute(path) || path.includes(':') || path.includes('\\')) throw new Error('State directory must be absolute and exclude path-list separators.');
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error('State directory must be owned by the current user and mode 0700.');
  }
  return path;
}

export function artifactDirectory(pin) {
  return join(base, 'artifacts', pin.sha256);
}

export function workspacePaths(root) {
  const state = join(base, 'workspaces', sha(root));
  return { state, config: join(state, 'config.json') };
}

export async function trustedGitDirectory(path) {
  const root = await realpath(path);
  const [stat, metadata] = await Promise.all([lstat(root, { bigint: true }), lstat(join(root, '.git'), { bigint: true })]);
  const uid = BigInt(process.getuid());
  if (!stat.isDirectory() || !metadata.isDirectory() || stat.uid !== uid ||
      metadata.uid !== uid || ((stat.mode | metadata.mode) & 0o022n)) {
    throw new Error('Choose a locally owned Git checkout with a regular private .git directory.');
  }
  return { root, identity: [stat.dev, stat.ino, metadata.dev, metadata.ino].join(':') };
}

export async function repositoryLayoutAllowed(repository) {
  const denied = [
    '.git/commondir', '.git/gitdir', '.git/worktrees', '.git/modules',
    '.git/objects/info/alternates', '.git/objects/info/http-alternates', '.gitmodules',
  ];
  try {
    const [absent, [config, objects, refs]] = await Promise.all([
      Promise.all(denied.map(name => lstat(join(repository, name)).then(
        () => false, error => error.code === 'ENOENT',
      ))),
      Promise.all(['.git/config', '.git/objects', '.git/refs'].map(name => lstat(join(repository, name)))),
    ]);
    if (!absent.every(Boolean)) return false;
    return config.isFile() && config.nlink === 1 && config.size <= 65536 && objects.isDirectory() && refs.isDirectory();
  } catch {
    return false;
  }
}

export async function shipcheckLayoutAllowed(repository) {
  const dirNames = ['tests', 'test', 'spec', '__tests__', '.github/workflows', '.circleci', 'examples', 'demo', 'docs'];
  const readable = new Set(['README.md', 'readme.md', 'README', 'README.txt', 'README.rst',
    'kennel.toml', 'VERSION', 'package.json', 'Cargo.toml', 'Makefile']);
  try {
    let count = 0;
    for await (const entry of await opendir(repository)) {
      if (++count > 4096 || !(entry.isFile() || entry.isDirectory())) return false;
      if (entry.isFile() && (readable.has(entry.name) || entry.name.endsWith('.kujo'))) {
        const stat = await lstat(join(repository, entry.name));
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576) return false;
      }
    }
    for (const name of dirNames) {
      const path = join(repository, name);
      const stat = await lstat(path).catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      });
      if (!stat) continue;
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) {
        let count = 0;
        for await (const entry of await opendir(path)) {
          if (++count > 4096 || entry.isSymbolicLink()) return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function workspaceConfig({ root, identity }) {
  await privateDirectory(base);
  await privateDirectory(join(base, 'workspaces'));
  const paths = workspacePaths(root);
  await privateDirectory(paths.state);
  const data = JSON.parse(await readBoundedBytes(paths.config, 4096, privateRecord));
  if (data.schema === 'kujo.openclaw.workspace/v1' && data.workspace_identity !== identity) {
    const error = new Error('Confirm this checkout by rerunning setup.');
    error.code = 'workspace_rebind_required';
    throw error;
  }
  if (data.schema !== 'kujo.openclaw.workspace/v1' || data.repository !== root ||
      typeof data.ship !== 'boolean') {
    throw new Error('Review the workspace configuration or rerun setup.');
  }
  await Promise.all(['home', 'receipts', 'audit'].map(name => privateDirectory(join(paths.state, name))));
  return { ...paths, repository: root, workspace_identity: identity, ship: data.ship };
}

export async function workspaceUnchanged(snapshot) {
  try {
    const checkout = await trustedGitDirectory(snapshot.repository);
    const current = await workspaceConfig(checkout);
    return JSON.stringify(current) === JSON.stringify(snapshot);
  } catch {
    return false;
  }
}

function isExecutable(stat) {
  return stat.isFile() && (stat.mode & 0o022n) === 0n && (stat.mode & 0o111n) !== 0n &&
    (stat.uid === BigInt(process.getuid()) || stat.uid === 0n);
}

function fileIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.mtimeNs, stat.ctimeNs].join(':');
}

export async function runtimeUnchanged(runtime) {
  try {
    const stat = await lstat(runtime.path, { bigint: true });
    return isExecutable(stat) && fileIdentity(stat) === runtime.identity;
  } catch {
    return false;
  }
}

export async function verifyRuntime() {
  const pin = lock.runtimes[target];
  if (!pin) return null;
  const candidates = [join(artifactDirectory(pin), 'kujo'), join(homedir(), '.local', 'bin', 'kujo'),
    '/opt/homebrew/bin/kujo', '/usr/local/bin/kujo', '/usr/bin/kujo'];
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate);
      const stat = await verifiedFile(resolved, pin.binary_bytes, pin.binary_sha256, isExecutable);
      if (!stat) continue;
      const record = { path: resolved, identity: fileIdentity(stat) };
      if (await runtimeUnchanged(record)) return record;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
    }
  }
  return null;
}

export async function readRuntime() {
  return (await verifyRuntime())?.path ?? null;
}

export async function sourceState(repo, entry, verify = false) {
  try {
    const dir = artifactDirectory(lock.sources[repo]);
    await privateDirectory(dir);
    try {
      if (!(await lstat(join(dir, entry))).isFile()) return 'modified';
    } catch (error) {
      if (error.code === 'ENOENT') return 'modified';
      throw error;
    }
    if (verify && !await verifySourceTree(dir, lock.sources[repo], { reuse: true })) return 'modified';
    return 'present';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    return 'modified';
  }
}
