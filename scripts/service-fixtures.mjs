import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const issue = () => randomBytes(32).toString('hex');
const gitRev = root => execFileSync('/usr/bin/git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

async function reservePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function startServiceFixtures(root, env) {
  const { KUJO_OPENCLAW_TEST_CMS_SOURCE: cms, KUJO_OPENCLAW_TEST_WATCHDOG_SOURCE: watchdog,
    KUJO_OPENCLAW_TEST_LEASH_BINARY: leash, KUJO_OPENCLAW_TEST_KUJO_BINARY: runtime } = process.env;
  if (!cms || !watchdog || !leash || !runtime) {
    throw new Error('Provide local CMS, Watchdog and Leash fixtures plus the pinned Kujo executable.');
  }
  await mkdir(root, { mode: 0o700 });
  const children = [];
  const leashConfig = join(root, 'leash-config.yml');
  const stop = async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      child.kill('SIGTERM');
      for (let i = 0; i < 30 && child.exitCode === null && child.signalCode === null; i++) await delay(100);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }));
    await rm(leashConfig, { force: true });
  };
  function launch(bin, argv, cwd, vars) {
    const child = spawn(bin, argv, { cwd, env: { PATH: '/usr/bin:/bin', LANG: 'C', ...vars },
      stdio: 'ignore' });
    child.on('error', () => {});
    children.push(child);
    return child;
  }
  async function ready(child, url) {
    for (let i = 0; i < 300; i++) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error('A canonical test service exited.');
      try {
        if ((await fetch(url, { signal: AbortSignal.timeout(500) })).ok) return;
      } catch {}
      await delay(100);
    }
    throw new Error('A canonical test service did not become ready.');
  }

  try {
    const cmsPort = await reservePort();
    const cmsOrigin = 'http://127.0.0.1:' + cmsPort;
    const cmsToken = issue();
    const cmsChild = launch(runtime, ['run', '--interpreter', 'backend/runtime/main.kujo'], cms, {
      CMS_API_HOST: '127.0.0.1', CMS_API_PORT: String(cmsPort), CMS_API_TOKEN: cmsToken,
      CMS_ALLOW_BOOTSTRAP_TOKEN: 'true', CMS_ENFORCE_BOOTSTRAP_TOKEN_ROTATION: 'false',
      CMS_DB_PATH: join(root, 'cms.db'), CMS_SITE_URL: cmsOrigin,
      CMS_EXTENSION_INBOX_DIR: join(root, 'extensions-inbox'), CMS_EXTENSION_STORE_DIR: join(root, 'extensions'),
      CMS_MEDIA_INBOX_DIR: join(root, 'media-inbox'), CMS_MEDIA_STORE_DIR: join(root, 'media'),
    });
    const watchdogPort = await reservePort();
    const watchdogOrigin = 'http://127.0.0.1:' + watchdogPort;
    const watchdogToken = issue();
    const exporter = join(root, 'watchdog-exporters.json');
    await writeFile(exporter, '{"schema_version":"watchdog.exporters.v1","exporters":[]}', { mode: 0o600 });
    const watchdogChild = launch(runtime, ['run', join(watchdog, 'dashboard_server.kujo'), '--interpreter', '--isolated-imports'], root, {
      KUJO_MODULE_PATH: watchdog, WDG_HOST: '127.0.0.1', WDG_PORT: String(watchdogPort),
      WDG_DB_PATH: join(root, 'watchdog.db'), WDG_PROXY_CONFIG_PATH: join(root, 'proxy.json'),
      WDG_SOURCES_CONFIG_PATH: join(root, 'sources.json'), WDG_EXPORTERS_CONFIG_PATH: exporter,
      WDG_API_AUTH_MODE: 'token', WDG_API_AUTH_TOKEN: watchdogToken,
      WDG_PROXY_AUTHZ_MODE: 'token', WDG_PROXY_AUTHZ_TOKEN: watchdogToken,
    });

    const leashPort = await reservePort();
    const leashOrigin = 'http://127.0.0.1:' + leashPort;
    const bootstrap = issue();
    await writeFile(leashConfig, JSON.stringify({
      machine: { name: 'Kujo OpenClaw qualification', id: 'fixture' },
      bind: { host: '127.0.0.1', port: leashPort }, auth: { token: bootstrap, jwt_secret: issue() },
      storage: { db_path: join(root, 'leash.db') }, logging: { audit_log_path: join(root, 'leash-audit.jsonl') },
      notifications: { fcm: { enabled: false }, chatops: { enabled: false, dispatch_bridge: { enabled: false } } },
    }), { flag: 'wx', mode: 0o600 });
    const leashChild = launch(leash, [leashConfig], root, {});

    await Promise.all([
      ready(cmsChild, cmsOrigin + '/health'),
      ready(watchdogChild, watchdogOrigin + '/readyz'),
      ready(leashChild, leashOrigin + '/health'),
    ]);
    const registration = await fetch(leashOrigin + '/devices/register', { method: 'POST',
      headers: { authorization: 'Bearer ' + bootstrap, 'content-type': 'application/json' },
      body: '{"name":"openclaw-fixture"}', signal: AbortSignal.timeout(5000) });
    assert.equal(registration.status, 201);
    const registered = await registration.json();
    assert.equal(typeof registered.token, 'string');
    env.KUJO_OPENCLAW_LEASH_TOKEN = registered.token;
    env.KUJO_OPENCLAW_WATCHDOG_TOKEN = watchdogToken;
    env.KUJO_OPENCLAW_ABILITY_GATEWAY_TOKEN = cmsToken;
    const event = {
      schema: 'kujo.intervention-request/v2', request_id: 'request-openclaw-fixture', boundary_id: 'boundary-fixture',
      run_id: 'run-fixture', state_revision: 1, reason: { type: 'evaluation_failed', message: 'Fixture check' },
      summary: 'Local OpenClaw qualification with notifications disabled', policy_decision_ref: 'policy-fixture',
      evidence: [], preservation: { status: 'satisfied' }, allowed_actions: ['retry_evaluation', 'abort'],
      created_at: new Date().toISOString(), expires_at: null, callback: { target: 'dispatch://resume-decision/run-fixture' },
      run: { workflow_id: 'fixture', step_id: 'gate', attempt: 1 }, routing: { channels: [], audience: [] },
      security: { contains_sensitive_data: false },
    };
    return {
      stop, event, cmsOrigin, leashOrigin, config: { watchdogPort, watchdogTelemetry: true, watchdogReadPaths: ['/api/stats'],
        leashPort, abilityGatewayPort: cmsPort, abilityGatewayIds: ['kujo.cms.site.inspect'],
        abilityGatewayOutput: [{ abilityId: 'kujo.cms.site.inspect', fields: ['service'] }] },
      async verifyTelemetry(id) {
        const response = await fetch(watchdogOrigin + '/api/telemetry/v2/records?producer=kujo-openclaw', {
          headers: { authorization: 'Bearer ' + watchdogToken }, signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200);
        const { data: { records } } = await response.json();
        const document = records.find(item => item.record?.record_id === id)?.record;
        assert.ok(document);
        assert.deepEqual(document.content, []);
        assert.equal(document.attributes['openclaw.observation'], 'agent_report');
      },
      provenance: { cms: gitRev(cms), watchdog: gitRev(watchdog),
        leash_sha256: createHash('sha256').update(await readFile(leash)).digest('hex'),
        runtime_sha256: createHash('sha256').update(await readFile(runtime)).digest('hex') },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
