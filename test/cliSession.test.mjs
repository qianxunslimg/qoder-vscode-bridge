import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createFakeQoderCli } from './helpers/fakeQoderCli.mjs';
import { BridgeDiagnostics } from '../out/diagnostics.js';
import {
  CliSession,
  DEFAULT_MCP_SERVER_NAME,
  QODER_NATIVE_CALL_ID_PREFIX,
  buildCliArgs,
} from '../out/cliSession.js';
import { DEFAULT_CLI_CAPABILITIES } from '../out/qoderCli.js';

const pingTool = {
  name: 'bridge_ping',
  description: 'Ping the VS Code bridge.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
  },
};

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function collectSink() {
  const text = [];
  const thinking = [];
  return {
    text,
    thinking,
    sink: {
      onTextDelta(value) { text.push(value); },
      onThinkingDelta(value) { thinking.push(value); },
    },
  };
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('buildCliArgs matches the proven qodercli stream-json and MCP protocol', () => {
  const mcpConfig = { mcpServers: { [DEFAULT_MCP_SERVER_NAME]: { type: 'http' } } };
  const args = buildCliArgs({
    model: 'Fast',
    modelOptions: { thinking: 'adaptive', reasoningEffort: 'high', contextWindow: 400_000 },
    includePartialMessages: true,
    mcpConfig,
    serverName: DEFAULT_MCP_SERVER_NAME,
  });
  assert.deepEqual(args, [
    '-p', '-m', 'Fast',
    '--thinking', 'adaptive',
    '--reasoning-effort', 'high',
    '--context-window', '400000',
    '--no-session-persistence',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', JSON.stringify(mcpConfig),
    '--allowed-mcp-server-names', DEFAULT_MCP_SERVER_NAME,
    '--setting-sources', 'local',
    '--settings', JSON.stringify({ mcp: { lazyLoad: false } }),
    '--disallowed-tools', 'ImageUnderstand',
  ]);

  const textOnly = buildCliArgs({ model: 'Auto' });
  assert.equal(textOnly.includes('--mcp-config'), false);
  assert.equal(textOnly.includes('--allowed-mcp-server-names'), false);
  assert.equal(optionValue(textOnly, '--thinking'), 'adaptive');
  assert.equal(optionValue(textOnly, '--tools'), '');
  assert.equal(optionValue(textOnly, '--output-format'), 'stream-json');
  assert.ok(textOnly.includes('--strict-mcp-config'));
  assert.ok(textOnly.includes('--include-partial-messages'));

  const thinkingEnabled = buildCliArgs({
    model: 'Fast',
    modelOptions: { thinking: 'enabled', thinkingBudget: 4096, reasoningEffort: 'auto' },
  });
  assert.equal(optionValue(thinkingEnabled, '--thinking'), 'enabled');
  assert.equal(optionValue(thinkingEnabled, '--thinking-budget'), '4096');
  assert.equal(thinkingEnabled.includes('--reasoning-effort'), false);

  const downgraded = buildCliArgs({
    model: 'Fast',
    modelOptions: { thinking: 'enabled' },
  });
  assert.equal(optionValue(downgraded, '--thinking'), 'adaptive');
  assert.equal(downgraded.includes('--thinking-budget'), false);

  const disabled = buildCliArgs({
    model: 'Fast',
    modelOptions: { reasoningEffort: 'off' },
    includePartialMessages: false,
  });
  assert.equal(optionValue(disabled, '--thinking'), 'disabled');
  assert.equal(optionValue(disabled, '--reasoning-effort'), 'off');
  assert.equal(disabled.includes('--include-partial-messages'), false);
});

test('respects runtime-probed CLI capabilities when building arguments', () => {
  const capabilities = {
    ...DEFAULT_CLI_CAPABILITIES,
    thinking: false,
    reasoningEffort: false,
    contextWindow: false,
    mcpConfig: false,
    allowedMcpServerNames: false,
    settingSources: false,
    settings: false,
    disallowedTools: false,
    includePartialMessages: false,
  };
  const args = buildCliArgs({
    model: 'Fast',
    modelOptions: { thinking: 'adaptive', reasoningEffort: 'high', contextWindow: 200_000 },
    mcpConfig: { mcpServers: { x: {} } },
    serverName: 'x',
    capabilities,
  });
  assert.equal(args.includes('--thinking'), false);
  assert.equal(args.includes('--reasoning-effort'), false);
  assert.equal(args.includes('--context-window'), false);
  assert.equal(args.includes('--mcp-config'), false);
  assert.equal(args.includes('--allowed-mcp-server-names'), false);
  assert.equal(args.includes('--setting-sources'), false);
  assert.equal(args.includes('--settings'), false);
  assert.equal(args.includes('--disallowed-tools'), false);
  assert.equal(args.includes('--include-partial-messages'), false);
  assert.equal(optionValue(args, '--tools'), '');
  assert.ok(args.includes('--strict-mcp-config'));
});

test('streams text and thinking deltas in an isolated working directory and cleans up', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  try {
    const env = { ...process.env, FAKE_QODER_ARGS_FILE: recordFile, FAKE_QODER_TEXT: 'live-text' };
    const logs = [];
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: 'hello from test',
      env,
      authToken: 'test-pat-secret',
      diagnostics: new BridgeDiagnostics(true, (line) => logs.push(line)),
    });
    const output = collectSink();
    const boundary = await session.start(output.sink);
    assert.deepEqual(boundary, { kind: 'done', text: 'live-text', credits: 1.5 });
    assert.equal(output.thinking.join(''), 'fake-thinking');
    assert.equal(output.text.join(''), 'live-text');
    assert.equal(session.initModel, 'Fast');
    assert.ok(session.initRegisteredTools.includes('Bash'));
    assert.equal(session.lastResult?.totalCredits, 1.5);
    assert.equal(session.isUsable(), true);
    assert.equal(typeof session.pid, 'number');

    const records = fake.readRecords(recordFile);
    assert.equal(records.length, 1);
    assert.equal(records[0].hasPat, true);
    assert.notEqual(records[0].cwd, process.cwd());
    assert.ok(existsSync(records[0].cwd), 'isolated workdir exists while session runs');
    assert.equal(records[0].args.includes('--mcp-config'), false);
    assert.equal(records[0].args.includes('--allowed-mcp-server-names'), false);
    assert.equal(optionValue(records[0].args, '--tools'), '');
    assert.equal(optionValue(records[0].args, '--input-format'), 'stream-json');
    assert.equal(optionValue(records[0].args, '--output-format'), 'stream-json');
    assert.equal(optionValue(records[0].args, '--setting-sources'), 'local');

    await session.close();
    assert.equal(existsSync(records[0].cwd), false);
    const serializedLogs = logs.join('\n');
    assert.ok(logs.some((line) => line.includes('cli_spawn')));
    assert.ok(logs.some((line) => line.includes('cli_result')));
    assert.equal(serializedLogs.includes('test-pat-secret'), false);
    assert.equal(serializedLogs.includes('hello from test'), false);
  } finally {
    rmFake(fake);
  }
});

function rmFake(fake) {
  rmSync(fake.dir, { recursive: true, force: true });
}

test('groups thinking by block, ignores signatures and redactions, and only fills missing snapshots', () => {
  const session = new CliSession({ cliPath: 'unused', model: 'smodel', prompt: 'test' });
  const parts = [];
  session.currentSink = {
    onTextDelta() { assert.fail('thinking must not become answer text'); },
    onThinkingDelta(text, id) { parts.push({ text, id }); },
  };
  const stream = (event) => session.handleEvent({ type: 'stream_event', event });
  const delta = (index, thinking) => stream({
    type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking },
  });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  delta(0, 'one');
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'private' } });
  delta(0, 'two');
  stream({ type: 'content_block_stop', index: 0 });
  stream({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'private' } });
  stream({ type: 'content_block_stop', index: 1 });
  delta(2, 'three');
  stream({ type: 'content_block_stop', index: 2 });
  session.handleEvent({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: 'onetwo' },
    { type: 'redacted_thinking', data: 'private' },
    { type: 'thinking', thinking: 'three' },
    { type: 'thinking', thinking: 'four' },
  ] } });
  assert.deepEqual(parts.map((p) => p.text), ['one', 'two', 'three', 'four']);
  assert.equal(parts[0].id, parts[1].id);
  for (const [part, index] of [[0, 0], [2, 2], [3, 3]]) {
    assert.ok(parts[part].id.startsWith(`${session.sessionId}-thinking-${index}-`));
  }
  assert.deepEqual(session.thinkingStats, { deltaCount: 3, deltaLength: 11 });
  delta(2, 'new block');
  assert.notEqual(parts[4].id, parts[2].id);
  stream({ type: 'message_start' });
  session.handleEvent({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'next' }] } });
  assert.equal(parts[5].text, 'next');
  assert.notEqual(parts[5].id, parts[0].id);
});

test('uses assistant blocks when partial messages are disabled', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  try {
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Auto',
      prompt: 'assistant mode',
      includePartialMessages: false,
      env: { ...process.env, FAKE_QODER_ARGS_FILE: recordFile },
    });
    const output = collectSink();
    const boundary = await session.start(output.sink);
    assert.equal(output.thinking.join(''), 'assistant-hidden-reasoning');
    assert.equal(output.text.join(''), 'assistant-fallback-text');
    assert.equal(boundary.kind, 'done');
    assert.equal(boundary.text, 'assistant-fallback-text');
    const record = fake.readRecords(recordFile)[0];
    assert.equal(record.args.includes('--include-partial-messages'), false);
    assert.equal(record.hasPat, false);
    await session.close();
  } finally {
    rmFake(fake);
  }
});

test('streams assistant blocks before the result when requested partials are unsupported', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  const output = collectSink();
  let textAtResult;
  const session = new CliSession({
    cliPath: fake.cliPath,
    model: 'Auto',
    prompt: 'unsupported partials',
    includePartialMessages: true,
    capabilities: { ...DEFAULT_CLI_CAPABILITIES, includePartialMessages: false },
    env: { ...process.env, FAKE_QODER_ARGS_FILE: recordFile, FAKE_QODER_TEXT: 'final-only' },
    onResult() { textAtResult = output.text.join(''); },
  });
  try {
    const boundary = await session.start(output.sink);
    assert.equal(fake.readRecords(recordFile)[0].args.includes('--include-partial-messages'), false);
    assert.equal(textAtResult, 'assistant-fallback-text');
    assert.deepEqual(output.thinking, ['assistant-hidden-reasoning']);
    assert.equal(boundary.text, 'final-only');
  } finally {
    await session.close();
    rmFake(fake);
  }
});

test('surfaces CLI result errors with structured telemetry cleanup', async () => {
  const fake = createFakeQoderCli();
  try {
    const telemetry = [];
    const terminated = [];
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: '[FAKE_RESULT_ERROR]',
      env: { ...process.env },
      onResult: (value) => telemetry.push(value),
      onTerminated: (value) => terminated.push(value),
    });
    await assert.rejects(
      () => session.start(collectSink().sink),
      /synthetic upstream failure/,
    );
    assert.equal(telemetry.length, 1);
    assert.equal(telemetry[0].subtype, 'error_during_execution');
    assert.equal(telemetry[0].totalCredits, 0.25);
    assert.equal(terminated.length, 1);
    assert.equal(terminated[0], session);
    assert.equal(session.isUsable(), false);
    await session.close();
  } finally {
    rmFake(fake);
  }
});

test('routes tool calls through loopback MCP, continues the same session, and leaks no secrets', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  try {
    const logs = [];
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: 'Please invoke the bridge ping tool.',
      nativeTools: [pingTool],
      authToken: 'secret-pat-token',
      env: {
        ...process.env,
        FAKE_QODER_ARGS_FILE: recordFile,
        FAKE_TOOL_ARGS: JSON.stringify({ message: 'hello-tool' }),
      },
      diagnostics: new BridgeDiagnostics(true, (line) => logs.push(line)),
    });
    const firstSink = collectSink();
    const boundary = await session.start(firstSink.sink);
    assert.equal(boundary.kind, 'tool_call');
    assert.equal(boundary.invocation.name, 'bridge_ping');
    assert.deepEqual(boundary.invocation.input, { message: 'hello-tool' });
    assert.ok(boundary.invocation.callId.startsWith(QODER_NATIVE_CALL_ID_PREFIX));
    assert.equal(session.hasPendingCall(boundary.invocation.callId), true);
    assert.equal(session.isUsable(), true);

    const record = fake.readRecords(recordFile)[0];
    assert.equal(record.hasPat, true);
    assert.equal(optionValue(record.args, '--tools'), '');
    assert.equal(optionValue(record.args, '--allowed-mcp-server-names'), DEFAULT_MCP_SERVER_NAME);
    const mcp = JSON.parse(optionValue(record.args, '--mcp-config'));
    const server = mcp.mcpServers[DEFAULT_MCP_SERVER_NAME];
    assert.equal(server.type, 'http');
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(server.trust, true);
    assert.deepEqual(server.alwaysAllow, ['bridge_ping']);
    assert.deepEqual(server.toolOverrides, {
      bridge_ping: { alwaysLoad: true, exposedName: 'bridge_ping' },
    });
    const mcpToken = server.headers.Authorization.replace(/^Bearer\s+/, '');
    assert.match(mcpToken, /^[0-9a-f]{48}$/);

    const secondSink = collectSink();
    const done = await session.continueWithToolResult({
      callId: boundary.invocation.callId,
      text: 'PONG_FROM_HOST',
      isError: false,
    }, secondSink.sink);
    assert.equal(firstSink.thinking.join(''), 'fake-thinking');
    assert.equal(done.kind, 'done');
    assert.equal(done.text, 'TOOL_ACK:PONG_FROM_HOST');
    assert.equal(secondSink.text.join(''), 'TOOL_ACK:PONG_FROM_HOST');
    assert.equal(session.hasPendingCall(boundary.invocation.callId), false);
    assert.equal(done.credits, 1.5);

    const serializedLogs = logs.join('\n');
    assert.equal(serializedLogs.includes('secret-pat-token'), false);
    assert.equal(serializedLogs.includes(mcpToken), false);
    assert.equal(serializedLogs.includes('PONG_FROM_HOST'), false);
    assert.equal(serializedLogs.includes('Please invoke'), false);
    assert.ok(logs.some((line) => line.includes('tool_call')));
    assert.ok(logs.some((line) => line.includes('tool_result_received')));
    await session.close();
  } finally {
    rmFake(fake);
  }
});

test('continuing an unknown pending tool call fails cleanly', async () => {
  const fake = createFakeQoderCli();
  try {
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: 'hello',
      env: { ...process.env },
      nativeTools: [],
    });
    const boundary = await session.start(collectSink().sink);
    assert.equal(boundary.kind, 'done');
    await assert.rejects(
      () => session.continueWithToolResult({ callId: 'qoder-native-missing', text: 'x', isError: false }, collectSink().sink),
      /No pending Qoder CLI tool call/,
    );
    await session.close();
  } finally {
    rmFake(fake);
  }
});

test('times out an unanswered host tool call and releases the session', async () => {
  const fake = createFakeQoderCli();
  try {
    let timeoutNotified;
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: 'invoke tool',
      nativeTools: [pingTool],
      nativeToolResultTimeoutMs: 100,
      idleTimeoutMs: 5000,
      env: { ...process.env },
      onToolTimeout: (name, timeoutMs) => { timeoutNotified = { name, timeoutMs }; },
    });
    const boundary = await session.start(collectSink().sink);
    assert.equal(boundary.kind, 'tool_call');
    await waitFor(() => timeoutNotified !== undefined);
    assert.deepEqual(timeoutNotified, { name: 'bridge_ping', timeoutMs: 100 });
    await waitFor(() => !session.isUsable());
    await session.close();
  } finally {
    rmFake(fake);
  }
});

test('cancels a stalled CLI session promptly and terminates its process group', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  try {
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: '[FAKE_HANG]',
      idleTimeoutMs: 10_000,
      killGraceMs: 150,
      env: { ...process.env, FAKE_QODER_ARGS_FILE: recordFile },
    });
    const started = session.start(collectSink().sink);
    await waitFor(() => session.pid !== undefined);
    const pid = session.pid;
    await waitFor(() => fake.readRecords(recordFile).length > 0);
    const cwd = fake.readRecords(recordFile)[0].cwd;
    assert.equal(isProcessAlive(pid), true);
    await session.cancel('user stopped');
    await assert.rejects(() => started, (error) => error.name === 'AbortError');
    await session.close();
    assert.equal(isProcessAlive(pid), false);
    assert.equal(existsSync(cwd), false);
  } finally {
    rmFake(fake);
  }
});

test('uses SIGKILL fallback when a cancellable CLI ignores SIGTERM', async () => {
  const fake = createFakeQoderCli();
  try {
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: '[FAKE_HANG]',
      idleTimeoutMs: 10_000,
      killGraceMs: 100,
      env: { ...process.env, FAKE_QODER_IGNORE_SIGTERM: '1' },
    });
    const started = session.start(collectSink().sink);
    await waitFor(() => session.pid !== undefined);
    const pid = session.pid;
    await session.cancel('hard stop');
    await assert.rejects(() => started, (error) => error.name === 'AbortError');
    await session.close();
    assert.equal(isProcessAlive(pid), false);
  } finally {
    rmFake(fake);
  }
});

test('reports idle timeout errors with actionable configuration guidance', async () => {
  const fake = createFakeQoderCli();
  try {
    const session = new CliSession({
      cliPath: fake.cliPath,
      model: 'Fast',
      prompt: '[FAKE_HANG]',
      idleTimeoutMs: 100,
      killGraceMs: 100,
      env: { ...process.env },
    });
    await assert.rejects(
      () => session.start(collectSink().sink),
      /qoderBridge\.sdkIdleTimeoutMs/,
    );
    await session.close();
  } finally {
    rmFake(fake);
  }
});
