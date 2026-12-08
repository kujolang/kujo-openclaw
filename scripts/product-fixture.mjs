import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const definitions = [
  ['kujo_dispatch_checkpoint_decide', 'dispatch-decide'],
  ['kujo_foreman_repair', 'foreman-repair'],
  ['kujo_foreman_verify', 'foreman-verify'],
  ['kujo_kennel_install', 'kennel-install'],
  ['kujo_muzzle_run', 'muzzle-run'],
  ['kujo_workflows_loop', 'workflow-loop'],
];
export const productTools = definitions.map(([tool]) => tool);

export async function prepareProductFixtures({ workspace, fixture, home, execute, bin, git }) {
  const { KUJO_OPENCLAW_TEST_PRODUCT_IMAGE: image, KUJO_OPENCLAW_TEST_DOCKER: docker,
    KUJO_OPENCLAW_TEST_DOCKER_SOCKET: socket } = process.env;
  if (!image || !docker || !socket) throw new Error('Provide the immutable product image and a local Docker engine.');
  const container = (...args) => execFileSync(docker, ['run', '--rm', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m',
    '--user', process.getuid() + ':' + process.getgid(), '--mount', 'type=bind,source=' + workspace + ',target=/workspace',
    '--workdir', '/workspace', '--env', 'HOME=/tmp', '--env', 'DISPATCH_OFFLINE_FIXTURE=true',
    '--env', 'DISPATCH_ROOT=/opt/kujo-products/dispatch', '--env',
    'KUJO_MODULE_PATH=' + args[1].split('/').slice(0, 4).join('/'), image, '/usr/local/bin/kujo', ...args], {
    env: { PATH: '/usr/bin:/bin', HOME: home, DOCKER_CONFIG: home, DOCKER_HOST: 'unix://' + socket },
    timeout: 40000, encoding: 'utf8',
  });
  const job = join(workspace, '.kujo-openclaw-job');
  const dispatch = join(workspace, 'dispatch-runs');
  await mkdir(job);
  await mkdir(dispatch);
  container('run', '/opt/kujo-products/dispatch/tests/resume_policy_fixture.kujo', '--interpreter', '--isolated-imports', '--', 'dispatch-runs', 'v2', 'direct');
  const decision = await readFile(join(dispatch, 'decision.json'), 'utf8');
  const decisionData = JSON.parse(decision);
  const runId = decisionData.run_id;
  const published = container('run', '/opt/kujo-products/dispatch/dispatch.kujo', '--interpreter', '--isolated-imports', '--',
    'checkpoint', runId, '--output-root', 'dispatch-runs');
  const checkpoint = JSON.parse(published).checkpoint.checkpoint_id;
  await writeFile(join(job, 'dispatch-decision.json'), decision);
  await writeFile(join(workspace, 'main.kujo'), 'print("Foreman checked this fixture")\n');
  const original = 'An operation with threee words.\n';
  await writeFile(join(workspace, 'readme.txt'), original);
  await writeFile(join(job, 'foreman-repair.json'), JSON.stringify({ path: 'readme.txt',
    expected_digest: createHash('sha256').update(original).digest('hex'), find: 'threee', replace: 'three' }));
  await mkdir(join(workspace, 'deps', 'fixture-lib'), { recursive: true });
  await writeFile(join(workspace, 'deps', 'fixture-lib', 'kennel.toml'),
    '[package]\nname = "fixture-lib"\nversion = "0.1.0"\n[dependencies]\n');
  await writeFile(join(workspace, 'deps', 'fixture-lib', 'module.kujo'), 'export func value() { return 13 }\n');
  await writeFile(join(workspace, 'kennel.toml'), '[package]\nname = "openclaw-fixture"\nversion = "0.1.0"\n[dependencies]\n');
  container('run', '/opt/kujo-products/kennel/kennel.kujo', '--interpreter', '--isolated-imports', '--',
    'add', 'file:./deps/fixture-lib', '--alias', 'fixture-lib', '--project-dir', '/workspace');
  await mkdir(join(workspace, '.muzzle', 'manifests'), { recursive: true });
  await mkdir(join(workspace, '.muzzle', 'workflows'), { recursive: true });
  await writeFile(join(workspace, '.muzzle', 'manifests', 'fixture.json'), JSON.stringify({
    schema_version: 'muzzle.manifest/v1', name: 'fixture', summary: 'Verify a committed artifact',
    runner: 'bash', script: 'workflows/fixture.sh', args: [], quiet_by_default: true,
    safety: { require_git_repo: false, allow_dirty_tree: true, requires_network: false },
  }));
  await writeFile(join(workspace, '.muzzle', 'workflows', 'fixture.sh'),
    '#!/bin/bash\nset -eu\ntest -f main.kujo\nprintf "muzzle-verified\\n" > .muzzle-verified\n');
  await writeFile(join(workspace, 'loop.yml'), 'objective: "Verify an OpenClaw fixture"\nmax_iterations: 1\nmax_no_progress: 1\neval_gates:\n  - id: fixture\n    command: "test -f main.kujo"\n    required: true\ncommit:\n  enabled: false\n  push: false\n');
  execute(git('add', '-f', '--', '.kujo-openclaw-job', 'dispatch-runs', 'main.kujo', 'readme.txt', 'kennel.toml', 'deps', '.muzzle', 'loop.yml'));
  execute(git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Workcell product fixtures'));
  const selections = { 'dispatch-decide': checkpoint, 'foreman-verify': 'verify-kujo-check', 'muzzle-run': 'fixture' };
  const plans = {};
  for (const [name, mode] of definitions) {
    const plan = join(fixture, mode + '.json');
    const definition = execute(bin('plan-source-workcell', '--image', image, '--image-platform', 'linux-x64', '--mode', mode,
      ...(selections[mode] ? ['--operation-selection', selections[mode]] : [])));
    await writeFile(plan, definition);
    const bound = JSON.parse(execute(bin('bind-workcell', '--workspace', workspace, '--plan-file', plan,
      '--select', mode, '--docker-bin', docker, '--docker-socket', socket)));
    plans[name] = { plan_id: bound.plan_id, plan_sha256: bound.plan_sha256, workspace_sha256: bound.workspace_sha256 };
  }
  return { plans, dispatchRun: runId, decisionId: decisionData.decision_id, original };
}
