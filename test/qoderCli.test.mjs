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
    assert.equal(fake.readRecords(recordFile).length, 2);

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
