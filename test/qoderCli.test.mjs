import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeQoderCli } from './helpers/fakeQoderCli.mjs';
import {
  DEFAULT_CLI_CAPABILITIES,
  QoderCliClient,
  authCacheKey,
  parseCliCapabilities,
  parseCliStatusOutput,
  parseModelListOutput,
  resolveQoderCliPath,
} from '../out/qoderCli.js';

test('resolves qodercli from config, QODER_CLI_PATH, or PATH', () => {
  const fake = createFakeQoderCli();
  try {
    assert.equal(resolveQoderCliPath(fake.cliPath, {}), fake.cliPath);
    assert.throws(() => resolveQoderCliPath('/definitely/missing/qodercli', {}), /not an executable file/);
    assert.equal(resolveQoderCliPath('', { QODER_CLI_PATH: fake.cliPath, PATH: '' }), fake.cliPath);
    assert.throws(() => resolveQoderCliPath('', { QODER_CLI_PATH: '/missing/qodercli', PATH: '' }), /QODER_CLI_PATH is not an executable/);
    assert.equal(resolveQoderCliPath('', { PATH: fake.dir }), join(fake.dir, 'qodercli'));
    assert.throws(() => resolveQoderCliPath('', { PATH: fake.dir + '/empty' }), /qodercli was not found/);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('expands a home-relative configured CLI path', () => {
  const fake = createFakeQoderCli();
  try {
    const resolved = resolveQoderCliPath(`~/${fake.dir.split('/').at(-1)}/qodercli`, {
      HOME: fake.dir.split('/').slice(0, -1).join('/'),
    });
    assert.equal(resolved, fake.cliPath);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('auth cache keys never contain raw tokens', () => {
  assert.equal(authCacheKey(undefined), 'local');
  assert.equal(authCacheKey('   '), 'local');
  const key = authCacheKey('super-secret-token');
  assert.match(key, /^pat:[0-9a-f]{64}$/);
  assert.equal(key.includes('super-secret-token'), false);
  assert.equal(authCacheKey('super-secret-token'), key);
  assert.notEqual(authCacheKey('other-token'), key);
});

test('parses status JSON, model lists, and --help capabilities defensively', () => {
  const status = parseCliStatusOutput(JSON.stringify({
    logged_in: true,
    version: ' 1.1.109 ',
    auth_source: 'local',
    account_type: 'enterprise',
    login_method: 'browser',
    username: 'tester',
    email: 'tester@example.com',
    user_type: 'enterprise',
  }));
  assert.deepEqual(status, {
    loggedIn: true,
    version: '1.1.109',
    authSource: 'local',
    accountType: 'enterprise',
    loginMethod: 'browser',
    username: 'tester',
    email: 'tester@example.com',
    userType: 'enterprise',
  });
  assert.equal(parseCliStatusOutput('{"logged_in":false}').loggedIn, false);
  assert.throws(() => parseCliStatusOutput('not json'), /did not return valid JSON/);
  assert.throws(() => parseCliStatusOutput('[]'), /unexpected payload/);

  assert.deepEqual(parseModelListOutput('\nMODEL\nAuto\n\nFast\nAuto\nError: something\nQwen3.8-Max\n'), [
    'Auto',
    'Fast',
    'Qwen3.8-Max',
  ]);
  assert.deepEqual(parseModelListOutput('  MODEL  \r\n  Ultimate  \r\n'), ['Ultimate']);

  const help = [
    '--input-format --output-format --include-partial-messages',
    '--thinking --thinking-budget --reasoning-effort --context-window',
    '--no-session-persistence --tools --strict-mcp-config --mcp-config',
    '--allowed-mcp-server-names --setting-sources --settings --disallowed-tools',
  ].join(' ');
  assert.deepEqual(parseCliCapabilities(help), DEFAULT_CLI_CAPABILITIES);
  assert.deepEqual(parseCliCapabilities(''), DEFAULT_CLI_CAPABILITIES);
  const limited = parseCliCapabilities('Usage: qodercli --input-format --output-format');
  assert.equal(limited.inputFormat, true);
  assert.equal(limited.outputFormat, true);
  assert.equal(limited.mcpConfig, false);
  assert.equal(limited.thinking, false);
});

test('probes version and capabilities, caches them, and supports forced refresh', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  let now = 1_000;
  try {
    const env = { ...process.env, FAKE_QODER_ARGS_FILE: recordFile };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => env,
      now: () => now,
    });
    const probe = await client.probe();
    assert.equal(probe.cliPath, fake.cliPath);
    assert.equal(probe.version, '1.1.109');
    assert.equal(probe.helpAvailable, true);
    assert.deepEqual(probe.capabilities, DEFAULT_CLI_CAPABILITIES);
    assert.deepEqual(fake.readRecords(recordFile).map((r) => r.args), [['--version'], ['--help']]);

    await client.probe();
    assert.equal(fake.readRecords(recordFile).length, 2);

    now += 5 * 60 * 1000 + 1;
    await client.probe();
    assert.equal(fake.readRecords(recordFile).length, 4);

    await client.probe({ force: true });
    assert.equal(fake.readRecords(recordFile).length, 6);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

for (const [scenario, overrides, supported] of [
  ['accepted', {}, true],
  ['rejected with nonzero exit', { FAKE_QODER_PARTIAL_EXIT: '2' }, false],
  ['unknown option despite exit zero', { FAKE_QODER_PARTIAL_STDERR: "error: unknown option '--include-partial-messages'" }, false],
  ['ignored by help but rejected by parser', { FAKE_QODER_REJECT_PARTIAL: '1' }, false],
]) {
  test(`probes and caches hidden --include-partial-messages: ${scenario}`, async (t) => {
    const fake = createFakeQoderCli();
    t.after(() => rmSync(fake.dir, { recursive: true, force: true }));
    const recordFile = join(fake.dir, 'args.jsonl');
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => ({
        ...process.env,
        FAKE_QODER_ARGS_FILE: recordFile,
        FAKE_QODER_HELP: 'Usage: qodercli --input-format --output-format',
        ...overrides,
      }),
    });
    const probe = await client.probe();
    assert.equal(probe.capabilities.includePartialMessages, supported);
    assert.equal(probe.capabilities.tools, false);
    const calls = fake.readRecords(recordFile).map((r) => r.args);
    assert.deepEqual(calls[2], ['--include-partial-messages', '--help']);
    assert.equal(await client.probe(), probe);
    assert.equal(fake.readRecords(recordFile).length, calls.length);
  });
}

test('reads and caches status and model lists keyed by auth identity', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  let now = 5_000;
  try {
    const env = {
      ...process.env,
      FAKE_QODER_ARGS_FILE: recordFile,
      FAKE_QODER_STATUS_JSON: JSON.stringify({ logged_in: true, version: '1.1.109', auth_source: 'local' }),
    };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => env,
      now: () => now,
    });
    const status = await client.status({ authKey: 'local' });
    assert.equal(status.loggedIn, true);
    assert.equal(status.authSource, 'local');
    assert.equal(fake.readRecords(recordFile).filter((r) => r.args[0] === 'status').length, 1);
    await client.status({ authKey: 'local' });
    assert.equal(fake.readRecords(recordFile).filter((r) => r.args[0] === 'status').length, 1);

    await client.status({ authKey: 'pat:abc' });
    assert.equal(fake.readRecords(recordFile).filter((r) => r.args[0] === 'status').length, 2);
    client.invalidateStatus();
    await client.status({ authKey: 'local' });
    assert.equal(fake.readRecords(recordFile).filter((r) => r.args[0] === 'status').length, 3);

    const models = await client.listModels({ authKey: 'local' });
    assert.deepEqual(models, ['Auto', 'Ultimate', 'Fast', 'Efficient', 'Qwen3.8-Max']);
    const listCalls = () => fake.readRecords(recordFile).filter((r) => r.args.includes('--list-models')).length;
    assert.equal(listCalls(), 1);
    await client.listModels({ authKey: 'local' });
    assert.equal(listCalls(), 1);
    await client.listModels({ authKey: 'pat:abc' });
    assert.equal(listCalls(), 2);

    now += 5 * 60 * 1000 + 1;
    await client.listModels({ authKey: 'local' });
    assert.equal(listCalls(), 3);
    await client.listModels({ authKey: 'local', force: true });
    assert.equal(listCalls(), 4);
    client.clearCache();
    await client.listModels({ authKey: 'local' });
    assert.equal(listCalls(), 5);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('surfaces actionable CLI failures for status and model listing', async () => {
  const fake = createFakeQoderCli();
  try {
    const env = {
      ...process.env,
      FAKE_QODER_STATUS_EXIT: '1',
      FAKE_QODER_STATUS_STDERR: 'not logged in',
      FAKE_QODER_MODELS_EXIT: '2',
      FAKE_QODER_MODELS_STDERR: 'list unavailable',
    };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => env,
    });
    await assert.rejects(() => client.status({ authKey: 'local' }), /qodercli status failed: not logged in/);
    await assert.rejects(() => client.listModels({ authKey: 'local' }), /qodercli --list-models failed: list unavailable/);

    const emptyDir = mkdtempSync(join(tmpdir(), 'qoder-empty-'));
    try {
      const envEmpty = { ...env, FAKE_QODER_MODELS_EXIT: '', FAKE_QODER_MODELS: 'MODEL\n' };
      const clientEmpty = new QoderCliClient({
        configuredPath: () => fake.cliPath,
        env: () => envEmpty,
      });
      await assert.rejects(() => clientEmpty.listModels(), /returned no models/);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('reads real model metadata and usage through qodercli --sdk and caches them', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'sdk.jsonl');
  let now = 10_000;
  try {
    const env = {
      ...process.env,
      FAKE_QODER_ARGS_FILE: recordFile,
      FAKE_QODER_SDK_FAIL_METHODS: '',
    };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => env,
      now: () => now,
    });
    const models = await client.listModelCatalog({ authKey: 'local', authToken: 'super-secret-pat-value' });
    assert.deepEqual(models.map((model) => model.value), ['auto', 'gmodel', 'eff']);
    const sdkRecords = fake.readRecords(recordFile).filter((record) => record.sdk === true);
    assert.ok(sdkRecords.some((record) => record.event === 'spawn' && record.args.includes('--sdk')));
    const init = sdkRecords.find((record) => record.event === 'request' && record.subtype === 'daemon.initialize');
    assert.equal(init?.authType, 'accessToken');
    assert.equal(init?.hasAccessToken, true);
    const modelsRequest = sdkRecords.find((record) => record.subtype === 'daemon.get_models');
    assert.equal(modelsRequest?.fetchStrategy, 'live');
    assert.equal(JSON.stringify(fake.readRecords(recordFile)).includes('super-secret-pat-value'), false);

    const spawnCount = () => fake.readRecords(recordFile)
      .filter((record) => record.sdk === true && record.event === 'spawn').length;
    assert.equal(spawnCount(), 1);
    await client.listModelCatalog({ authKey: 'local', authToken: 'super-secret-pat-value' });
    assert.equal(spawnCount(), 1);
    await client.listModelCatalog({ authKey: 'pat:other', authToken: 'super-secret-pat-value' });
    assert.equal(spawnCount(), 2);
    await client.listModelCatalog({ authKey: 'local', force: true, authToken: 'super-secret-pat-value' });
    assert.equal(spawnCount(), 3);

    const usage = await client.getUsageInfo({ authKey: 'local', authToken: 'super-secret-pat-value' });
    assert.equal(usage.usage.orgResourcePackage.remaining, 8498);
    const usageSpawns = () => fake.readRecords(recordFile)
      .filter((record) => record.sdk === true && record.event === 'spawn').length;
    const before = usageSpawns();
    await client.getUsageInfo({ authKey: 'local', authToken: 'super-secret-pat-value' });
    assert.equal(usageSpawns(), before);
    now += 30_000 + 1;
    await client.getUsageInfo({ authKey: 'local', authToken: 'super-secret-pat-value' });
    assert.equal(usageSpawns(), before + 1);

    client.clearCache();
    await client.listModelCatalog({ authKey: 'local', authToken: 'super-secret-pat-value' });
    assert.equal(usageSpawns(), before + 2);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('uses local qodercli auth in --sdk when no PAT is supplied', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'sdk-local.jsonl');
  try {
    const env = { ...process.env, FAKE_QODER_ARGS_FILE: recordFile };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => env,
    });
    await client.listModelCatalog({ authKey: 'local' });
    const init = fake.readRecords(recordFile)
      .find((record) => record.event === 'request' && record.subtype === 'daemon.initialize');
    assert.equal(init?.authType, 'qodercli');
    assert.equal(init?.hasAccessToken, false);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('surfaces sanitized --sdk failures and supports unsupported or hanging CLI versions', async () => {
  const fake = createFakeQoderCli();
  try {
    const failingEnv = {
      ...process.env,
      FAKE_QODER_SDK_FAIL_METHODS: 'initialize',
    };
    const failing = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => failingEnv,
    });
    await assert.rejects(
      () => failing.listModelCatalog({ authKey: 'local' }),
      /qodercli --sdk failed \(UNSUPPORTED\): sdk initialize unsupported/,
    );

    const methodEnv = {
      ...process.env,
      FAKE_QODER_SDK_FAIL_METHODS: 'get_usage_info',
    };
    const methodClient = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => methodEnv,
    });
    await assert.rejects(
      () => methodClient.getUsageInfo({ authKey: 'local' }),
      /qodercli --sdk failed \(UNAVAILABLE\): usage unavailable/,
    );

    const unsupportedEnv = {
      ...process.env,
      FAKE_QODER_SDK_UNSUPPORTED: '1',
      FAKE_QODER_SDK_STDERR: 'unsupported user@example.com Bearer sekret-token-value',
    };
    const unsupported = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => unsupportedEnv,
    });
    await assert.rejects(
      () => unsupported.listModelCatalog({ authKey: 'local' }),
      (error) => {
        assert.match(error.message, /qodercli --sdk exited before completing \(2\): unsupported/);
        assert.equal(error.message.includes('user@example.com'), false);
        assert.equal(error.message.includes('sekret-token-value'), false);
        assert.match(error.message, /\[redacted-email\]/);
        return true;
      },
    );

    const hangEnv = {
      ...process.env,
      FAKE_QODER_SDK_HANG: '1',
      FAKE_QODER_IGNORE_SIGTERM: '1',
    };
    const hanging = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => hangEnv,
      timeoutMs: 1000,
    });
    await assert.rejects(
      () => hanging.getUsageInfo({ authKey: 'local' }),
      /qodercli --sdk timed out after 1s/,
    );

    const invalidEnv = {
      ...process.env,
      FAKE_QODER_SDK_USAGE_JSON: 'null',
    };
    const invalid = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => invalidEnv,
    });
    await assert.rejects(
      () => invalid.getUsageInfo({ authKey: 'local' }),
      /unexpected payload/,
    );
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});
