import { privateRecord, readBoundedBytes, singleLink } from './bounded-file.mjs';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, opendir, realpath, symlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { privateDirectory, repositoryLayoutAllowed, safePath, sha, trustedGitDirectory, verifiedFile, workspaceUnchanged } from './platform.mjs';
import { engineIdentity } from './workcell-runs.mjs';
import { readPlan } from './workflows.mjs';
import { verifySourceTree } from './source-integrity.mjs';

const exec = promisify(execFile);
const lock = JSON.parse(readFileSync(new URL('../../manifests/software-factory.json', import.meta.url), 'utf8'));
const { revision } = lock;
const operation = 'runtime.verify.python-cli';
const image = 'kujolang/factory-cli:local';
const qualifiedImage = 'sha256:0c858030a48881dd918554ea0420070659c282d21703630ff7df23657618e0f8';
const qualification = 'qualified-cli-fixtures-linux-amd64';
const failure = (code, message) => ({ ok: false, code, message });
const gitEnv = { PATH: safePath, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
  GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

function containsPath(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

export async function factoryInstallation(directory, workspace) {
  const factory = await trustedGitDirectory(directory);
  if (containsPath(workspace, factory.root) || containsPath(factory.root, workspace) ||
      !await repositoryLayoutAllowed(factory.root)) {
    throw new Error('Use a standalone Software Factory installation outside the agent checkout.');
  }
  const { stdout } = await exec('/usr/bin/git', ['--no-replace-objects', '-C', factory.root, 'rev-parse', '--verify', 'HEAD'],
    { env: gitEnv, timeout: 10000, maxBuffer: 65536 });
  if (stdout.trim() !== revision) throw new Error('The Factory revision changed.');
  const checks = await Promise.all(Object.entries(lock.tree).map(async ([name, pin]) => {
    const file = join(factory.root, name);
    return pin.tree_sha256 ? verifySourceTree(file, pin) : verifiedFile(file, pin.bytes, pin.sha256);
  }));
  if (checks.some(ok => !ok)) throw new Error('The pinned Factory controller files failed integrity verification.');
  const host = `${process.platform}-${process.arch}`;
  const pin = lock.runtimes[host];
  if (!pin) throw new Error('This Factory runtime is qualified for macOS and Linux x64 hosts.');
  const runtime = join(factory.root, 'node_modules', '@kujolang', 'kujo-' + host, 'bin', 'kujo');
  if (await realpath(runtime) !== runtime || !await verifiedFile(runtime, pin.bytes, pin.sha256,
    stat => Boolean(stat.mode & 0o100n) && !(stat.mode & 0o022n))) {
    throw new Error('Install the pinned Software Factory Kujo runtime.');
  }
  return { ...factory, runtime };
}

export function factoryInputs(source, rawCases) {
  const cases = JSON.parse(rawCases);
  if (!source.trim() || Buffer.byteLength(source) > 16000 || !Array.isArray(cases) || cases.length < 1 || cases.length > 4 ||
      cases.some(entry => !entry || Object.keys(entry).sort().join(',') !== 'args,exitCode,stdout' ||
        !Array.isArray(entry.args) || entry.args.length > 8 || entry.args.some(arg => typeof arg !== 'string' || arg.length > 128 || arg.includes('\0')) ||
        typeof entry.stdout !== 'string' || Buffer.byteLength(entry.stdout) > 4096 || !Number.isInteger(entry.exitCode) ||
        entry.exitCode < 0 || entry.exitCode > 124)) throw new Error('Provide one Python source file and up to four bounded CLI cases.');
  return cases;
}

async function saveEnvelope(path, value) {
  const body = JSON.stringify(value);
  await writeFile(path, JSON.stringify({ body, sha256: sha(body) }), { flag: 'wx', mode: 0o600 });
}

async function readEnvelope(path) {
  const { body, sha256 } = JSON.parse(await readPlan(path));
  if (typeof body !== 'string' || sha(body) !== sha256) throw new Error('Evidence has changed.');
  return JSON.parse(body);
}

const caseRecords = ['preflight.json', 'definition.json', 'execution-profile.json', 'effective.json', 'cleanup.json'];

export async function verifyFactoryCases(run, cases) {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 4) throw new Error('Unexpected factory case inventory.');
  const evidence = join(run, 'evidence');
  if (await realpath(evidence) !== evidence) throw new Error('Unexpected factory evidence directory.');
  let batch;
  for await (const item of await opendir(evidence)) {
    if (batch || !item.isDirectory() || !/^cli-runtime-[a-zA-Z0-9]{6}$/.test(item.name)) {
      throw new Error('Unexpected factory evidence batch.');
    }
    batch = join(evidence, item.name);
  }
  if (!batch) throw new Error('Missing factory evidence batch.');
  for (const [index, result] of cases.entries()) {
    const name = 'case-' + index;
    const folder = join(batch, name);
    if (result?.index !== index || result.ok !== true || result.evidence !== name ||
        await realpath(folder) !== folder) throw new Error('Factory case evidence did not match the verdict.');
    const checks = await Promise.allSettled(caseRecords.map(async key => {
      const expected = result.workcellRecords?.[key];
      return /^[0-9a-f]{64}$/.test(expected ?? '') &&
        sha(await readBoundedBytes(join(folder, key), 262144, singleLink)) === expected;
    }));
    if (checks.some(check => check.status !== 'fulfilled' || !check.value)) {
      throw new Error('Factory case evidence checksum changed.');
    }
  }
}

async function evaluate(record, factory, run, options) {
  const { root, runtime } = factory;
  const candidate = join(run, 'candidate');
  const home = join(run, 'home');
  const temp = join(run, 'tmp');
  const bin = join(run, 'bin');
  const cases = join(run, 'cases.json');
  const launcher = join(bin, 'kujo-isolated');
  await Promise.all([candidate, home, temp, bin].map(path => mkdir(path, { mode: 0o700 })));
  await Promise.all([writeFile(join(candidate, 'main.py'), record.source, { flag: 'wx', mode: 0o600 }),
    writeFile(cases, JSON.stringify(record.cases), { flag: 'wx', mode: 0o600 })]);
  const engine = await engineIdentity(record.engine.path, record.engine.endpoint);
  if (engine.identity !== record.engine.identity) throw new Error('Engine changed.');
  await Promise.all([
    symlink(engine.path, join(bin, 'docker')),
    symlink(runtime, join(bin, 'kujo-real')),
    writeFile(launcher, '#!/bin/sh\nKUJO_ISOLATED_IMPORTS=1 exec "${0%/*}/kujo-real" "$@"\n',
      { flag: 'wx', mode: 0o700 }),
  ]);
  const env = { ...gitEnv, PATH: bin + ':' + safePath, HOME: home, TMPDIR: temp,
    DOCKER_HOST: 'unix://' + engine.endpoint, DOCKER_CONFIG: home, FACTORY_WORKCELL_KUJO: launcher, FACTORY_PROVIDER: 'ollama' };
  const info = await exec(engine.path, ['info', '--format', '{{json .SecurityOptions}}'], { env, timeout: 10000, maxBuffer: 65536 });
  const features = JSON.parse(info.stdout);
  if (!Array.isArray(features) || !features.includes('name=rootless') || !features.includes('name=seccomp,profile=builtin')) {
    return failure('factory_engine_denied', 'Software Factory requires local rootless Docker and default seccomp.');
  }
  const inspected = await exec(engine.path, ['image', 'inspect', image, '--format', '{{.Id}}'], {
    env, timeout: 10000, maxBuffer: 65536,
  });
  if (inspected.stdout.trim() !== qualifiedImage) {
    return failure('factory_image_unqualified', 'The bound factory requires the pinned qualified Python runtime image.');
  }
  options.authorize();
  let stdout;
  let processExit = 0;
  try {
    ({ stdout } = await exec(process.execPath, [join(root, 'bin', 'software-factory.mjs'),
      'runtime', 'verify', 'python-cli', candidate, cases, join(run, 'evidence')],
    { cwd: root, env, timeout: 330000, maxBuffer: 262144 }));
  } catch (error) {
    if (error.code !== 1 || !error.stdout) throw error;
    processExit = error.code;
    stdout = error.stdout;
  }
  const canonical = JSON.parse(stdout);
  const sourceHash = sha('main.py\0' + Buffer.from(record.source).toString('base64'));
  if (canonical?.schema !== 'kujo.factory.cli-runtime-evaluation/v1' || canonical.profile !== 'python-cli' ||
      typeof canonical.ok !== 'boolean' || canonical.ok !== (processExit === 0) || canonical.deploymentAuthorized !== false ||
      canonical.sourceHash !== sourceHash || canonical.casesFileSha256 !== sha(JSON.stringify(record.cases)) ||
      !Array.isArray(canonical.results) || canonical.results.length !== record.cases.length) {
    throw new Error('Missing canonical verdict for the admitted candidate and cases.');
  }
  const qualified = canonical.qualification === qualification && canonical.results.every(result => result.imageId === qualifiedImage);
  await writeFile(join(run, 'factory-receipt.json'), stdout, { flag: 'wx', mode: 0o600 });
  if (canonical.ok && qualified) await verifyFactoryCases(run, canonical.results);
  return { ok: canonical.ok && qualified, receipt_sha256: sha(stdout), provider_calls: 0, operation,
    outcome: qualified ? (canonical.ok ? 'passed' : 'failed') : 'unqualified',
    qualification: qualified ? qualification : 'unqualified-image-diagnostic' };
}

export async function handleFactoryRun({ config, request, options, approval, runId }) {
  const workspace = sha(config.workspace_identity);
  const runs = join(config.state, 'factory-runs');
  if (!await workspaceUnchanged(config)) return failure('authority_changed', 'The workspace binding changed.');
  if (request.tool === 'kujo_factory_receipt') {
    try {
      await privateDirectory(runs);
      const run = await privateDirectory(join(runs, request.input.run_id));
      const admission = await readEnvelope(join(run, 'admission.json'));
      if (admission.workspace_sha256 !== workspace || admission.context.agent !== request.context.agent ||
          admission.context.session !== request.context.session) throw new Error('Evidence scope mismatch.');
      const result = await readEnvelope(join(run, 'result.json'));
      const receipt = await readBoundedBytes(join(run, 'factory-receipt.json'), 262144, privateRecord);
      if (sha(receipt) !== result.receipt_sha256) throw new Error('Factory receipt changed.');
      if (result.ok) await verifyFactoryCases(run, JSON.parse(receipt).results);
      options.authorize();
      return { ...result, evidence_verified: true, run_id: request.input.run_id };
    } catch { return failure('factory_evidence_unavailable', 'No verified factory result from this checkout and agent session.'); }
  }
  let raw;
  try {
    const root = await privateDirectory(join(config.state, 'factory-plans'));
    const plans = await privateDirectory(join(root, workspace));
    raw = await readPlan(join(plans, request.input.plan_id + '.json'));
  } catch { return failure('factory_plan_unavailable', 'Ask the operator to bind a Software Factory verification plan.'); }
  const record = JSON.parse(raw);
  const summary = { plan_id: request.input.plan_id, plan_sha256: sha(raw), workspace_sha256: workspace,
    factory_id: 'software-factory', operation, factory_revision: revision, source_sha256: sha(record.source),
    cases: record.cases.length, image_id: qualifiedImage, provider_calls: 0 };
  if (request.tool === 'kujo_factory_plan') return { ok: true, ...summary };
  if (!approval) return failure('approval_required', 'OpenClaw must approve this exact plan.');
  if (summary.plan_sha256 !== request.input.plan_sha256 || workspace !== request.input.workspace_sha256) {
    return failure('factory_plan_changed', 'Inspect the current factory plan and request approval again.');
  }
  const factory = await factoryInstallation(record.factory.root, config.repository);
  if (factory.identity !== record.factory.identity) return failure('factory_installation_changed', 'Rebind the inspected factory installation.');
  await privateDirectory(runs, true);
  let count = 0;
  for await (const entry of await opendir(runs)) {
    if (entry.isDirectory() && ++count >= 128) return failure('factory_capacity', 'Archive terminal factory evidence before starting a new run.');
  }
  options.authorize();
  const run = join(runs, runId);
  await mkdir(run, { mode: 0o700 });
  await saveEnvelope(join(run, 'admission.json'), { ...summary, context: request.context, approval_digest: approval });
  try {
    const result = await evaluate(record, factory, run, options);
    if (result.receipt_sha256) await saveEnvelope(join(run, 'result.json'), result);
    return { ...result, run_id: runId };
  } catch {
    return { ...failure('factory_unconfirmed', 'Factory completion was not confirmed. Check private evidence before retrying.'), run_id: runId };
  }
}
