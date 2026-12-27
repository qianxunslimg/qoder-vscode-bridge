import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { createFakeQoderCli } from './helpers/fakeQoderCli.mjs';

import '../scripts/vscode-mock-require.cjs';

const require = createRequire(import.meta.url);
const vscode = require('vscode');
const {
  QoderModelProvider,
  cancellationError,
  createLanguageModelThinkingPart,
  isNativeToolCallId,
  latestNativeToolResult,
  latestNativeToolResults,
  readModelConfiguration,
  reportThinkingDelta,
  supportsLanguageModelThinkingPart,
  thinkingDelta,
} = await import('../out/provider.js');
const { DEFAULT_CLI_CAPABILITIES, QoderCliClient } = await import('../out/qoderCli.js');

const model = {
  id: 'Fast',
  name: 'Fast',
  family: 'qoder',
  version: '1.0.0',
  maxInputTokens: 100_000,
  maxOutputTokens: 8_000,
  isBYOK: true,
  isUserSelectable: true,
  capabilities: { toolCalling: true, imageInput: true },
};

const userMessages = (text) => [{
  role: vscode.LanguageModelChatMessageRole.User,
  content: [new vscode.LanguageModelTextPart(text)],
}];

const activeToken = {
  isCancellationRequested: false,
  onCancellationRequested() {
    return { dispose() {} };
  },
};

function fakeClient(cliPath, overrides = {}) {
  const calls = { status: 0, probe: 0, listModels: 0, clearCache: 0 };
  return {
    calls,
    resolveCliPath: overrides.resolveCliPath ?? (() => cliPath),
    async status(options) {
      calls.status += 1;
      if (overrides.status) return overrides.status(options);
      return { loggedIn: true, version: '1.1.109', authSource: 'local' };
    },
    async probe(options) {
      calls.probe += 1;
      if (overrides.probe) return overrides.probe(options);
      return {
        cliPath,
        version: '1.1.109',
        helpAvailable: true,
        capabilities: DEFAULT_CLI_CAPABILITIES,
      };
    },
    async listModels(options) {
      calls.listModels += 1;
      if (overrides.listModels) return overrides.listModels(options);
      return ['Auto', 'Fast', 'GLM-5.4'];
    },
    clearCache() {
      calls.clearCache += 1;
    },
  };
}

function withConfig(overrides, fn) {
  const original = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    get(key, fallback) {
      return Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : fallback;
    },
    async update() {},
  });
  const restore = () => {
    vscode.workspace.getConfiguration = original;
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function withEnv(overrides, fn) {
  const previous = {};
  for (const key of Object.keys(overrides)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function response(provider, messages, options = {}, token = activeToken, selectedModel = model) {
  const output = [];
  const promise = provider.provideLanguageModelChatResponse(
    selectedModel,
    messages,
    options,
    { report(part) { output.push(part); } },
    token,
  );
  return { promise, output };
}

test('native tool result helpers only read the newest user tool result and preserve images', () => {
  assert.equal(isNativeToolCallId('qoder-native-abc'), true);
  assert.equal(isNativeToolCallId('other'), false);
  const oldCall = new vscode.LanguageModelToolCallPart('qoder-native-old', 'old', {});
  const firstCall = new vscode.LanguageModelToolCallPart('qoder-native-first', 'first', {});
  const secondCall = new vscode.LanguageModelToolCallPart('qoder-native-second', 'second', {});
  const messages = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('turn')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [oldCall] },
    {
      role: vscode.LanguageModelChatMessageRole.User,
      content: [
        new vscode.LanguageModelToolResultPart(firstCall.callId, [new vscode.LanguageModelTextPart('first-result')]),
        new vscode.LanguageModelToolResultPart('not-native', [new vscode.LanguageModelTextPart('ignore')]),
        new vscode.LanguageModelToolResultPart(secondCall.callId, [new vscode.LanguageModelTextPart('duplicate')]),
        new vscode.LanguageModelToolResultPart(secondCall.callId, [
          new vscode.LanguageModelTextPart('second-result'),
          new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png'),
        ]),
      ],
    },
  ];
  const results = latestNativeToolResults(messages);
  assert.equal(results.length, 2);
  assert.equal(results[0].callId, secondCall.callId);
  assert.equal(results[0].text, 'second-result');
  assert.deepEqual(results[0].content, [
    { type: 'text', text: 'second-result' },
    { type: 'image', mimeType: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') },
  ]);
  assert.equal(results[1].callId, firstCall.callId);
  assert.equal(results[1].content, undefined);
  assert.equal(latestNativeToolResult(messages)?.callId, secondCall.callId);
  assert.equal(latestNativeToolResult([
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelTextPart('no')] },
  ]), undefined);
});

test('thinking helpers probe the host constructor at runtime', () => {
  assert.equal(thinkingDelta({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'abc' } } }), 'abc');
  assert.equal(thinkingDelta({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'no' } } }), undefined);
  assert.equal(thinkingDelta({ type: 'result' }), undefined);

  const reported = [];
  const progress = { report(part) { reported.push(part); } };
  reportThinkingDelta(progress, {
    type: 'stream_event',
    event: { delta: { type: 'thinking_delta', thinking: 'ignored-without-part' } },
  });
  const original = vscode.LanguageModelThinkingPart;
  try {
    delete vscode.LanguageModelThinkingPart;
    assert.equal(supportsLanguageModelThinkingPart(), false);
    assert.equal(createLanguageModelThinkingPart('x'), undefined);
    reportThinkingDelta(progress, {
      type: 'stream_event',
      event: { delta: { type: 'thinking_delta', thinking: 'still ignored' } },
    });
    assert.equal(reported.length, 0);

    class ThinkingPart {
      constructor(value) { this.value = value; }
    }
    vscode.LanguageModelThinkingPart = ThinkingPart;
    assert.equal(supportsLanguageModelThinkingPart(), true);
    assert.equal(createLanguageModelThinkingPart('legacy', 'block-id').value, 'legacy');
    reportThinkingDelta(progress, {
      type: 'stream_event',
      event: { delta: { type: 'thinking_delta', thinking: 'reported' } },
    });
    assert.equal(reported.length, 1);
    assert.equal(reported[0] instanceof ThinkingPart, true);
    assert.equal(reported[0].value, 'reported');
  } finally {
    if (original === undefined) delete vscode.LanguageModelThinkingPart;
    else vscode.LanguageModelThinkingPart = original;
  }
});

test('falls back to the built-in model list when qodercli catalog loading fails', async () => {
  const logs = [];
  const fake = createFakeQoderCli();
  try {
    const provider = new QoderModelProvider(
      { async get() { return undefined; } },
      (line) => logs.push(line),
      fakeClient(fake.cliPath, {
        listModels: async () => { throw new Error('catalog offline'); },
      }),
    );
    const snapshot = await provider.getCatalogSnapshot();
    assert.equal(snapshot.loadedFromQoder, false);
    assert.deepEqual(snapshot.models.map((item) => item.id), ['Auto', 'Ultimate', 'Fast', 'Efficient']);
    assert.ok(logs.some((line) => line.includes('model_catalog_fallback')));
    assert.equal(logs.some((line) => line.includes('catalog offline')), false);

    const local = await provider.getCatalogSnapshot({ allowNetwork: false });
    assert.equal(local.loadedFromQoder, false);
    assert.deepEqual(local.models.map((item) => item.id), ['Auto', 'Ultimate', 'Fast', 'Efficient']);
    provider.dispose();
  } finally {
    rmFake(fake);
  }
});

test('loads the live catalog, exposes model information, and refreshes on command', async () => {
  const fake = createFakeQoderCli();
  try {
    const client = fakeClient(fake.cliPath, {
      listModels: async () => ['Fast', 'GLM-5.4'],
    });
    const provider = new QoderModelProvider({ async get() { return undefined; } }, () => {}, client);
    let modelsChanged = 0;
    provider.onDidChangeLanguageModelChatInformation(() => { modelsChanged += 1; });

    assert.equal(await provider.refreshModels(), true);
    assert.equal(modelsChanged, 1);
    assert.equal(client.calls.clearCache, 1);
    const snapshot = await provider.getCatalogSnapshot();
    assert.equal(snapshot.loadedFromQoder, true);
    assert.deepEqual(snapshot.models.map((item) => item.id), ['Fast', 'GLM-5.4']);

    const info = await withConfig({ maxNativeTools: 32 }, () =>
      provider.provideLanguageModelChatInformation({}, activeToken));
    assert.equal(info.length, 2);
    assert.equal(info[0].id, 'Fast');
    assert.equal(info[0].capabilities.toolCalling, 32);

    assert.equal((await provider.getCliStatus(true)).loggedIn, true);
    assert.equal((await provider.getProbeInfo(true)).version, '1.1.109');
    assert.equal(client.calls.status, 1);
    assert.equal(client.calls.probe, 1);
    assert.equal(typeof provider.getCreditSourceDescription(), 'string');
    assert.match(provider.getCreditSourceDescription(), /result\.total_credits/);
    provider.dispose();
  } finally {
    rmFake(fake);
  }
});

test('local status bypasses stored and inherited PATs and force bypasses the status cache', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'status.jsonl');
  const env = {
    ...process.env,
    FAKE_QODER_ARGS_FILE: recordFile,
    QODER_PERSONAL_ACCESS_TOKEN: 'inherited-pat',
    FAKE_QODER_STATUS_JSON: JSON.stringify({ logged_in: false }),
  };
  const client = new QoderCliClient({ configuredPath: () => fake.cliPath, env: () => env });
  const provider = new QoderModelProvider({ async get() { return 'stored-pat'; } }, () => {}, client);
  try {
    await provider.getCliStatus();
    const local = { ignorePat: true };
    assert.equal((await provider.getCliStatus(false, local)).loggedIn, false);
    env.FAKE_QODER_STATUS_JSON = JSON.stringify({ logged_in: true, auth_source: 'local' });
    assert.equal((await provider.getCliStatus(false, local)).loggedIn, false);
    const status = await provider.getCliStatus(true, local);
    assert.equal(status.loggedIn, true);
    assert.equal(status.authSource, 'local');
    assert.equal(env.QODER_PERSONAL_ACCESS_TOKEN, 'inherited-pat');
    assert.deepEqual(fake.readRecords(recordFile).map((record) => record.hasPat), [true, false, false]);
    env.FAKE_QODER_STATUS_JSON = '{}';
    await assert.rejects(provider.getCliStatus(true, local), /did not return a login state/);
  } finally {
    provider.dispose();
    rmFake(fake);
  }
});

test('requires local qodercli login unless a PAT is supplied and reports status failures', async () => {
  const fake = createFakeQoderCli();
  try {
    let status = { loggedIn: false };
    let statusThrows = false;
    const client = fakeClient(fake.cliPath, {
      status: async () => {
        if (statusThrows) throw new Error('status command failed');
        return status;
      },
    });
    const provider = new QoderModelProvider({ async get() { return undefined; } }, () => {}, client);
    try {
      await assert.rejects(
        () => response(provider, userMessages('hello')).promise,
        /qodercli is not logged in.*qodercli login.*Personal Access Token/,
      );
      statusThrows = true;
      await assert.rejects(
        () => response(provider, userMessages('hello')).promise,
        /Unable to verify qodercli login status: status command failed/,
      );
      provider.dispose();
    } finally {
      provider.dispose();
    }
  } finally {
    rmFake(fake);
  }
});

test('non-vision models skip prior images but still reject current images', async (t) => {
  const provider = new QoderModelProvider({ async get() {} }, () => {}, fakeClient('fake'));
  t.after(() => provider.dispose());
  let prompt;
  t.mock.method(provider, 'runSession', async ({ session }) => { prompt = session.options.prompt; });
  const textOnly = { ...model, capabilities: { imageInput: false } };
  const first = userMessages('Screenshot');
  first[0].content.push(new vscode.LanguageModelDataPart(new Uint8Array([1]), 'image/png'));
  await response(provider, [...first, ...userMessages('Explain it')], {}, activeToken, textOnly).promise;
  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /\[historical image omitted\]/);
  await assert.rejects(response(provider, first, {}, activeToken, textOnly).promise, /does not support image input/);
});

test('budgets the CLI transcript from selected input tokens with a 48K floor and 750K ceiling', async (t) => {
  const provider = new QoderModelProvider({ async get() {} }, () => {}, fakeClient('fake'));
  t.after(() => provider.dispose());
  let prompt;
  t.mock.method(provider, 'runSession', async ({ session }) => { prompt = session.options.prompt; });
  const messages = userMessages(`${'a'.repeat(300_000)}MIDDLE${'b'.repeat(500_000)}`);
  for (const [contextWindow, expectedChars] of [
    [1_000_000, 750_000],
    [100_000, (100_000 - 8_192) * 3],
    [12_000, 48_000],
  ]) {
    await response(provider, messages, { modelConfiguration: { contextWindow } }).promise;
    const transcript = prompt.slice(prompt.indexOf('[user]'));
    assert.equal(transcript.length, expectedChars);
    assert.equal(transcript.includes('MIDDLE'), contextWindow === 1_000_000);
  }
});

test('streams text and thinking through a real CLI session, records credits, and keeps prompts private', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  const logs = [];
  const originalThinking = vscode.LanguageModelThinkingPart;
  try {
    class ThinkingPart {
      constructor(value, id, metadata) { Object.assign(this, { value, id, metadata }); }
    }
    vscode.LanguageModelThinkingPart = ThinkingPart;
    const client = fakeClient(fake.cliPath);
    const provider = new QoderModelProvider(
      { async get() { return 'fixture-secret-pat'; } },
      (line) => logs.push(line),
      client,
    );
    let creditsEvents = 0;
    provider.onDidChangeCredits(() => { creditsEvents += 1; });

    let responseResult;
    await withEnv({
      FAKE_QODER_ARGS_FILE: recordFile,
      FAKE_QODER_TEXT: 'visible answer',
      FAKE_QODER_RESULT_CREDITS: '2.75',
    }, async () => {
      responseResult = response(provider, userMessages('private prompt body'), { tools: [] });
      await responseResult.promise;
    });
    const { output } = responseResult;

    const thinking = output.find((part) => part instanceof ThinkingPart);
    assert.equal(thinking?.value, 'fake-thinking');
    assert.equal(thinking.metadata, undefined);
    const summaries = logs.filter((line) => line.includes(' thinking_summary '));
    assert.equal(summaries.length, 1);
    const summary = JSON.parse(summaries[0].split(' thinking_summary ')[1]);
    assert.equal(thinking.id, `${summary.sessionId}-thinking-0-0`);
    assert.deepEqual(summary, {
      sessionId: summary.sessionId, deltaCount: 1, deltaLength: 13,
      partCount: 1, textLength: 13, reportedCount: 1, status: 'reported',
    });
    assert.equal(logs.join('\n').includes('fake-thinking'), false);
    const text = output.filter((part) => part instanceof vscode.LanguageModelTextPart)
      .map((part) => part.value).join('');
    assert.equal(text, 'visible answer');
    assert.equal(provider.getCreditsSnapshot().turnCount, 1);
    assert.equal(provider.getCreditsSnapshot().totalCredits, 2.75);
    assert.equal(provider.getCreditsSnapshot().lastCredits, 2.75);
    assert.equal(creditsEvents, 1);
    assert.equal(typeof provider.getCreditsSnapshot().updatedAt, 'number');

    const record = fake.readRecords(recordFile)[0];
    assert.equal(record.hasPat, true);
    assert.equal(client.calls.status, 0, 'PAT skips local login preflight');
    assert.equal(record.args.includes('--mcp-config'), false);
    assert.equal(record.args[record.args.indexOf('--tools') + 1], '');
    const logsText = logs.join('\n');
    assert.ok(logs.some((line) => line.includes('request_started')));
    assert.ok(logs.some((line) => line.includes('request_completed')));
    assert.equal(logsText.includes('fixture-secret-pat'), false);
    assert.equal(logsText.includes('private prompt body'), false);
    assert.equal(logsText.includes('visible answer'), false);

    provider.resetCredits();
    assert.deepEqual(provider.getCreditsSnapshot(), { turnCount: 0, totalCredits: 0 });
    assert.equal(creditsEvents, 2);
    provider.dispose();
  } finally {
    if (originalThinking === undefined) delete vscode.LanguageModelThinkingPart;
    else vscode.LanguageModelThinkingPart = originalThinking;
    rmFake(fake);
  }
});

test('summarizes missing or throwing thinking APIs without exposing content or losing answers', async () => {
  const fake = createFakeQoderCli();
  const original = vscode.LanguageModelThinkingPart;
  const logs = [];
  const provider = new QoderModelProvider({ async get() {} }, (line) => logs.push(line), fakeClient(fake.cliPath));
  try {
    for (const status of ['unsupported', 'constructor_error', 'report_error', 'reported']) {
      if (status === 'unsupported') delete vscode.LanguageModelThinkingPart;
      else vscode.LanguageModelThinkingPart = class {
        constructor(value, id) {
          if (status === 'constructor_error') throw new Error(`private constructor: ${value}`);
          this.value = value;
          this.id = id;
        }
      };
      logs.length = 0;
      const fallback = status === 'reported';
      const answers = [];
      await provider.provideLanguageModelChatResponse(
        model, userMessages(fallback ? '[FAKE_ASSISTANT_BLOCKS]' : 'test'), {}, {
          report(part) {
            if (part instanceof vscode.LanguageModelTextPart) answers.push(part.value);
            else if (status === 'report_error') throw new Error(`private report: ${part.value}`);
            else assert.equal(part.value, 'assistant-hidden-reasoning');
          },
        }, activeToken,
      );
      assert.equal(answers.join(''), fallback ? 'assistant-fallback-text' : 'fake-text');
      const summaries = logs.filter((line) => line.includes(' thinking_summary '));
      assert.equal(summaries.length, 1);
      const summary = JSON.parse(summaries[0].split(' thinking_summary ')[1]);
      assert.equal(summary.status, status);
      assert.equal(summary.deltaCount, fallback ? 0 : 1);
      assert.equal(summary.deltaLength, fallback ? 0 : 13);
      assert.equal(summary.textLength, fallback ? 'assistant-hidden-reasoning'.length : 13);
      assert.equal(summary.reportedCount, fallback ? 1 : 0);
      assert.doesNotMatch(logs.join('\n'), /private|fake-thinking|assistant-hidden-reasoning/);
    }
  } finally {
    provider.dispose();
    if (original === undefined) delete vscode.LanguageModelThinkingPart;
    else vscode.LanguageModelThinkingPart = original;
    rmFake(fake);
  }
});

test('completes a native tool round trip through loopback MCP without built-in tool leaks', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  try {
    const hostTool = {
      name: 'run_in_terminal',
      description: 'Run a command in VS Code.',
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    };
    const client = fakeClient(fake.cliPath);
    const logs = [];
    const provider = new QoderModelProvider({ async get() { return 'fixture-pat'; } }, (line) => logs.push(line), client);
    let first;
    await withEnv({
      FAKE_QODER_ARGS_FILE: recordFile,
      FAKE_TOOL_ARGS: JSON.stringify({ command: 'echo provider' }),
    }, async () => {
      first = response(provider, userMessages('Run the host tool.'), {
        tools: [hostTool],
      });
      await first.promise;
    });

    const call = first.output.find((part) => part instanceof vscode.LanguageModelToolCallPart);
    assert.ok(call);
    assert.ok(call.callId.startsWith('qoder-native-'));
    assert.equal(call.name, 'run_in_terminal');
    assert.deepEqual(call.input, { command: 'echo provider' });
    assert.equal(provider.sessions.size, 1);
    assert.equal(fake.readRecords(recordFile).length, 1);

    const record = fake.readRecords(recordFile)[0];
    assert.equal(record.args[record.args.indexOf('--tools') + 1], '');
    assert.ok(record.args.includes('--strict-mcp-config'));
    const mcp = JSON.parse(record.args[record.args.indexOf('--mcp-config') + 1]);
    const server = mcp.mcpServers['qoder-vscode-bridge'];
    assert.deepEqual(server.alwaysAllow, ['run_in_terminal']);
    assert.deepEqual(server.toolOverrides, {
      run_in_terminal: { alwaysLoad: true, exposedName: 'run_in_terminal' },
    });
    assert.equal(record.args[record.args.indexOf('--allowed-mcp-server-names') + 1], 'qoder-vscode-bridge');
    assert.equal(server.alwaysAllow.includes('Bash'), false);

    const history = [
      ...userMessages('Run the host tool.'),
      { role: vscode.LanguageModelChatMessageRole.Assistant, content: [call] },
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [new vscode.LanguageModelToolResultPart(call.callId, [
          new vscode.LanguageModelTextPart('HOST_TOOL_PONG'),
        ])],
      },
    ];
    const second = response(provider, history, { tools: [hostTool] });
    await second.promise;
    const finalText = second.output.filter((part) => part instanceof vscode.LanguageModelTextPart)
      .map((part) => part.value).join('');
    assert.equal(finalText, 'TOOL_ACK:HOST_TOOL_PONG');
    assert.equal(second.output.some((part) => part instanceof vscode.LanguageModelToolCallPart), false);
    assert.equal(fake.readRecords(recordFile).length, 1, 'continuation reuses the same CLI session');
    const summaries = logs.filter((line) => line.includes(' thinking_summary '))
      .map((line) => JSON.parse(line.split(' thinking_summary ')[1]));
    assert.deepEqual(summaries.map((s) => s.deltaCount), [1, 0]);
    assert.equal(summaries[1].status, 'none');
    assert.equal(summaries[1].textLength, 0);
    assert.equal(provider.sessions.size, 0);
    assert.equal(provider.activeSessions.size, 0);
    assert.equal(provider.getCreditsSnapshot().turnCount, 1);
    provider.dispose();
  } finally {
    rmFake(fake);
  }
});

test('reconstructs a fresh transcript when a tracked native session is missing', async () => {
  const fake = createFakeQoderCli();
  const logs = [];
  try {
    const provider = new QoderModelProvider(
      { async get() { return 'fixture-pat'; } },
      (line) => logs.push(line),
      fakeClient(fake.cliPath),
    );
    const call = new vscode.LanguageModelToolCallPart('qoder-native-expired', 'run_in_terminal', { command: 'echo expired' });
    const history = [
      ...userMessages('[FAKE_NO_TOOL] Recover with the late result.'),
      { role: vscode.LanguageModelChatMessageRole.Assistant, content: [call] },
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [new vscode.LanguageModelToolResultPart(call.callId, [
          new vscode.LanguageModelTextPart('LATE_RESULT_FIXTURE'),
        ])],
      },
    ];
    let output;
    await withEnv({ FAKE_QODER_TEXT: 'fallback answer' }, async () => {
      const result = response(provider, history, {
        tools: [{
          name: 'run_in_terminal',
          description: 'Run a command.',
          inputSchema: { type: 'object' },
        }],
      });
      output = result.output;
      await result.promise;
    });
    const text = output.filter((part) => part instanceof vscode.LanguageModelTextPart)
      .map((part) => part.value).join('');
    assert.equal(text, 'fallback answer');
    assert.equal(output.some((part) => part instanceof vscode.LanguageModelToolCallPart), false);
    assert.ok(logs.some((line) => line.includes('native_session_missing')));
    provider.dispose();
  } finally {
    rmFake(fake);
  }
});

test('warns once per limit when host tools exceed maxNativeTools', async () => {
  const fake = createFakeQoderCli();
  const logs = [];
  const warnings = [];
  const previousWindow = vscode.window;
  try {
    vscode.window = {
      async showWarningMessage(message) { warnings.push(message); },
    };
    const tools = Array.from({ length: 9 }, (_, index) => ({
      name: `host_tool_${index}`,
      description: `Host tool ${index}.`,
      inputSchema: { type: 'object' },
    }));
    const provider = new QoderModelProvider(
      { async get() { return 'fixture-pat'; } },
      (line) => logs.push(line),
      fakeClient(fake.cliPath),
    );
    await withConfig({ maxNativeTools: 8, nativeToolLoop: true }, async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { promise } = response(provider, userMessages('[FAKE_NO_TOOL] hello'), { tools });
        await promise;
      }
    });
    const truncated = logs.filter((line) => line.includes('native_tools_truncated'));
    assert.equal(truncated.length, 1);
    assert.match(truncated[0], /"toolCount":9/);
    assert.match(truncated[0], /"selectedCount":8/);
    assert.match(truncated[0], /"maxNativeTools":8/);
    assert.equal(warnings.length, 1);
    provider.dispose();
  } finally {
    vscode.window = previousWindow;
    rmFake(fake);
  }
});

test('does not warn when deduplicated host tools fit under maxNativeTools', async () => {
  const fake = createFakeQoderCli();
  const logs = [];
  try {
    const tools = [
      { name: 'qoder_read_file', description: 'Read a workspace file.', inputSchema: { type: 'object' } },
      { name: 'read_file', description: 'Read a file.', inputSchema: { type: 'object' } },
      ...Array.from({ length: 7 }, (_, index) => ({
        name: `host_tool_${index}`,
        description: `Host tool ${index}.`,
        inputSchema: { type: 'object' },
      })),
    ];
    const provider = new QoderModelProvider(
      { async get() { return 'fixture-pat'; } },
      (line) => logs.push(line),
      fakeClient(fake.cliPath),
    );
    await withConfig({ maxNativeTools: 8, nativeToolLoop: true }, async () => {
      const { promise } = response(provider, userMessages('[FAKE_NO_TOOL] hello'), { tools });
      await promise;
    });
    assert.equal(logs.some((line) => line.includes('native_tools_truncated')), false);
    provider.dispose();
  } finally {
    rmFake(fake);
  }
});

test('cancels an active provider request with an AbortError and releases sessions', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'args.jsonl');
  try {
    let cancelListener;
    const token = {
      isCancellationRequested: false,
      onCancellationRequested(listener) {
        cancelListener = listener;
        return { dispose() {} };
      },
    };
    const provider = new QoderModelProvider(
      { async get() { return 'fixture-pat'; } },
      () => {},
      fakeClient(fake.cliPath),
    );
    await withEnv({
      FAKE_QODER_ARGS_FILE: recordFile,
    }, async () => {
      const { promise } = response(provider, userMessages('[FAKE_HANG]'), { tools: [] }, token);
      await waitFor(() => provider.activeSessions.size === 1);
      token.isCancellationRequested = true;
      cancelListener();
      await assert.rejects(promise, (error) => error.name === 'AbortError');
      await waitFor(() => provider.activeSessions.size === 0);
    });
    provider.dispose();
  } finally {
    rmFake(fake);
  }
});

test('disposing the provider rejects future calls and closes active sessions', async () => {
  const provider = new QoderModelProvider({ async get() { return undefined; } });
  provider.dispose();
  assert.deepEqual(
    await provider.provideLanguageModelChatInformation({}, activeToken),
    [],
  );
  await assert.rejects(
    () => provider.provideLanguageModelChatResponse(model, userMessages('hi'), {}, { report() {} }, activeToken),
    /disposed/,
  );
  assert.equal(await provider.refreshModels(), false);
  assert.equal(cancellationError().name, 'AbortError');
});

function rmFake(fake) {
  rmSync(fake.dir, { recursive: true, force: true });
}


test('loads real SDK metadata, applies modelOverrides live, and exposes picker schemas', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'sdk-provider.jsonl');
  const logs = [];
  const originalConfigListener = vscode.workspace.onDidChangeConfiguration;
  let configListener;
  try {
    vscode.workspace.onDidChangeConfiguration = (listener) => {
      configListener = listener;
      return { dispose() { configListener = undefined; } };
    };
    const env = { ...process.env, FAKE_QODER_ARGS_FILE: recordFile };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => env,
    });
    const provider = new QoderModelProvider(
      { async get() { return 'fixture-pat'; } },
      (line) => logs.push(line),
      client,
    );
    let modelsChanged = 0;
    provider.onDidChangeLanguageModelChatInformation(() => { modelsChanged += 1; });

    assert.equal(await provider.refreshModels(), true);
    assert.equal(modelsChanged, 1);
    assert.ok(fake.readRecords(recordFile).some((record) => record.event === 'spawn' && record.args.includes('--sdk')));
    const snapshot = await provider.getCatalogSnapshot();
    assert.equal(snapshot.loadedFromQoder, true);
    assert.deepEqual(snapshot.models.map((item) => item.id), ['auto', 'gmodel', 'eff']);
    const offlineSnapshot = await provider.getCatalogSnapshot({ allowNetwork: false });
    assert.equal(offlineSnapshot.loadedFromQoder, true);
    assert.deepEqual(offlineSnapshot.models.map((item) => item.id), ['auto', 'gmodel', 'eff']);
    const gmodel = snapshot.models.find((item) => item.id === 'gmodel');
    assert.equal(gmodel?.name, 'GLM-5.3');
    assert.equal(gmodel?.maxInputTokens, 180_000);
    assert.equal(gmodel?.availableContextWindows?.at(-1), 1_000_000);
    assert.equal(gmodel?.imageInput, true);
    assert.deepEqual(gmodel?.efforts, ['high', 'low', 'max']);

    assert.equal(typeof configListener, 'function');
    configListener({ affectsConfiguration: (section) => section === 'qoderBridge.modelOverrides' });
    assert.equal(modelsChanged, 2);
    configListener({ affectsConfiguration: () => false });
    assert.equal(modelsChanged, 2);
    configListener({ affectsConfiguration: (section) => section === 'qoderBridge.cliPath' });
    assert.equal(modelsChanged, 3);

    const info = await withConfig({
      maxNativeTools: 32,
      modelOverrides: {
        gmodel: { contextWindow: 400_000, reasoningEffort: 'high' },
      },
    }, () => provider.provideLanguageModelChatInformation({}, activeToken));
    assert.equal(info.length, 3);
    const defaultsInfo = await withConfig({
      maxNativeTools: 32,
      modelOverrides: {},
    }, () => provider.provideLanguageModelChatInformation({}, activeToken));
    const defaultGmodelInfo = defaultsInfo.find((item) => item.id === 'gmodel');
    assert.equal(defaultGmodelInfo.maxContextWindowTokens, 1_000_000);
    assert.equal(defaultGmodelInfo.configurationSchema?.properties.contextWindow?.default, 1_000_000);
    assert.equal(defaultGmodelInfo.configurationSchema?.properties.reasoningEffort?.default, 'max');
    assert.equal(
      defaultGmodelInfo.configurationSchema?.properties.reasoningEffort?.enumItemLabels?.[0],
      '默认（最大：max）',
    );

    const gmodelInfo = info.find((item) => item.id === 'gmodel');
    assert.equal(gmodelInfo.maxContextWindowTokens, 400_000);
    assert.equal(gmodelInfo.maxContextWindow, 400_000);
    assert.equal(gmodelInfo.maxInputTokens, 391_808);
    assert.equal(gmodelInfo.capabilities.imageInput, true);
    assert.equal(gmodelInfo.capabilities.toolCalling, 32);
    assert.deepEqual(gmodelInfo.configurationSchema?.properties.contextWindow?.enum, [
      200_000,
      400_000,
      1_000_000,
    ]);
    assert.equal(gmodelInfo.configurationSchema?.properties.contextWindow?.default, 400_000);
    assert.deepEqual(gmodelInfo.configurationSchema?.properties.reasoningEffort?.enum, [
      'auto',
      'high',
      'low',
      'max',
      'off',
    ]);
    assert.equal(gmodelInfo.configurationSchema?.properties.reasoningEffort?.default, 'high');

    const autoInfo = info.find((item) => item.id === 'auto');
    assert.equal(autoInfo.maxContextWindowTokens, 1_000_000);
    assert.equal(autoInfo.maxInputTokens, 991_808);
    assert.equal(autoInfo.configurationSchema?.properties.contextWindow?.default, 1_000_000);
    assert.equal(autoInfo.configurationSchema?.properties.reasoningEffort, undefined);

    const effInfo = info.find((item) => item.id === 'eff');
    assert.equal(effInfo.maxContextWindowTokens, 200_000);
    assert.equal(effInfo.maxInputTokens, 191_808);
    assert.equal(effInfo.capabilities.imageInput, false);
    assert.equal('configurationSchema' in effInfo, false);

    const unadvertised = await withConfig({
      modelOverrides: {
        gmodel: { contextWindow: 300_000, contextWindowPolicy: 'default' },
      },
    }, () => provider.provideLanguageModelChatInformation({}, activeToken));
    const explicitInfo = unadvertised.find((item) => item.id === 'gmodel');
    assert.equal(explicitInfo.maxContextWindowTokens, 300_000);
    assert.equal(explicitInfo.maxInputTokens, 291_808);
    assert.deepEqual(explicitInfo.configurationSchema?.properties.contextWindow?.enum, [
      200_000,
      300_000,
      400_000,
      1_000_000,
    ]);

    const defaultPolicy = await withConfig({
      modelOverrides: { gmodel: { contextWindowPolicy: 'default' } },
    }, () => provider.provideLanguageModelChatInformation({}, activeToken));
    const policyInfo = defaultPolicy.find((item) => item.id === 'gmodel');
    assert.equal(policyInfo.maxContextWindowTokens, 200_000);
    assert.equal(policyInfo.maxInputTokens, 191_808);
    assert.equal(policyInfo.configurationSchema?.properties.contextWindow?.default, 200_000);

    assert.equal(logs.join('\n').includes('fixture-pat'), false);
    provider.dispose();
  } finally {
    if (originalConfigListener === undefined) delete vscode.workspace.onDidChangeConfiguration;
    else vscode.workspace.onDidChangeConfiguration = originalConfigListener;
    rmFake(fake);
  }
});

test('falls back to --list-models when --sdk metadata is unavailable', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'sdk-fallback.jsonl');
  const logs = [];
  try {
    const env = { ...process.env, FAKE_QODER_ARGS_FILE: recordFile };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => ({ ...env, FAKE_QODER_SDK_FAIL_METHODS: 'get_models' }),
    });
    const provider = new QoderModelProvider(
      { async get() { return undefined; } },
      (line) => logs.push(line),
      client,
    );
    assert.equal(await provider.refreshModels(), true);
    const snapshot = await provider.getCatalogSnapshot();
    assert.equal(snapshot.loadedFromQoder, true);
    assert.deepEqual(snapshot.models.map((item) => item.id), [
      'Auto',
      'Ultimate',
      'Fast',
      'Efficient',
      'Qwen3.8-Max',
    ]);
    const records = fake.readRecords(recordFile);
    assert.ok(records.some((record) => record.event === 'spawn' && record.args.includes('--sdk')));
    assert.ok(records.some((record) => !record.sdk && record.args.includes('--list-models')));
    assert.ok(logs.some((line) => line.includes('model_catalog_sdk_fallback')));
    assert.equal(snapshot.models[0].maxContextWindow, undefined);
    provider.dispose();
  } finally {
    rmFake(fake);
  }
});

test('falls back when SDK metadata is empty and reads picker modelConfiguration safely', async () => {
  const fake = createFakeQoderCli();
  const logs = [];
  try {
    const base = fakeClient(fake.cliPath, {
      listModels: async () => ['Fast', 'GLM-5.4'],
    });
    const client = {
      ...base,
      async listModelCatalog() { return []; },
    };
    const provider = new QoderModelProvider({ async get() { return undefined; } }, (line) => logs.push(line), client);
    const snapshot = await provider.getCatalogSnapshot();
    assert.equal(snapshot.loadedFromQoder, true);
    assert.deepEqual(snapshot.models.map((item) => item.id), ['Fast', 'GLM-5.4']);
    assert.ok(logs.some((line) => line.includes('model_catalog_sdk_fallback')));
    provider.dispose();
  } finally {
    rmFake(fake);
  }

  assert.deepEqual(readModelConfiguration(undefined), {});
  assert.deepEqual(readModelConfiguration({}), {});
  assert.deepEqual(readModelConfiguration({ modelConfiguration: { contextWindow: '400000', reasoningEffort: 'high' } }), {
    contextWindow: 400_000,
    reasoningEffort: 'high',
  });
  assert.deepEqual(readModelConfiguration({ modelConfiguration: { contextSize: 300_000 } }), {
    contextWindow: 300_000,
  });
  assert.deepEqual(readModelConfiguration({ modelConfiguration: { contextWindow: 512, reasoningEffort: 'bogus' } }), {});
  assert.deepEqual(readModelConfiguration({ modelConfiguration: { contextWindow: 20_000_000 } }), {});
  assert.deepEqual(readModelConfiguration({ modelConfiguration: [] }), {});
});

test('uses picker modelConfiguration for requests and otherwise honors overrides', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'picker-config.jsonl');
  try {
    await withEnv({
      FAKE_QODER_ARGS_FILE: recordFile,
      FAKE_QODER_TEXT: 'picker answer',
    }, async () => {
      const client = new QoderCliClient({
        configuredPath: () => fake.cliPath,
      });
      const provider = new QoderModelProvider(
        { async get() { return 'fixture-pat'; } },
        () => {},
        client,
      );
      await provider.refreshModels();
      const selectedModel = {
        id: 'gmodel',
        name: 'GLM-5.3',
        family: 'qoder',
        version: 'gmodel',
        maxInputTokens: 391_808,
        maxOutputTokens: 8_192,
        isBYOK: true,
        isUserSelectable: true,
        capabilities: { toolCalling: true, imageInput: true },
      };

      await withConfig({
        modelOverrides: { gmodel: { contextWindow: 200_000, reasoningEffort: 'low' } },
      }, async () => {
        let before = fake.readRecords(recordFile).length;
        const picked = response(provider, userMessages('picker config'), {
          tools: [],
          modelConfiguration: { contextWindow: 400_000, reasoningEffort: 'high' },
        }, activeToken, selectedModel);
        await picked.promise;
        const pickedRecord = fake.readRecords(recordFile).slice(before)
          .find((record) => record.args.includes('--context-window'));
        assert.ok(pickedRecord, JSON.stringify(fake.readRecords(recordFile).slice(before)));
        assert.equal(
          pickedRecord.args[pickedRecord.args.indexOf('--context-window') + 1],
          '400000',
        );
        assert.equal(
          pickedRecord.args[pickedRecord.args.indexOf('--reasoning-effort') + 1],
          'high',
        );

        before = fake.readRecords(recordFile).length;
        const fromOverride = response(provider, userMessages('override config'), {
          tools: [],
          modelConfiguration: { contextWindow: 512, reasoningEffort: 'bogus' },
        }, activeToken, selectedModel);
        await fromOverride.promise;
        const overrideRecord = fake.readRecords(recordFile).slice(before)
          .find((record) => record.args.includes('--context-window'));
        assert.ok(overrideRecord);
        assert.equal(
          overrideRecord.args[overrideRecord.args.indexOf('--context-window') + 1],
          '200000',
        );
        assert.equal(
          overrideRecord.args[overrideRecord.args.indexOf('--reasoning-effort') + 1],
          'low',
        );
      });
      provider.dispose();
    });
  } finally {
    rmFake(fake);
  }
});

test('defaults requests without overrides to maximum context and highest reasoning effort', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'default-max.jsonl');
  try {
    await withEnv({
      FAKE_QODER_ARGS_FILE: recordFile,
      FAKE_QODER_TEXT: 'default answer',
    }, async () => {
      const client = new QoderCliClient({
        configuredPath: () => fake.cliPath,
      });
      const provider = new QoderModelProvider(
        { async get() { return 'fixture-pat'; } },
        () => {},
        client,
      );
      await provider.refreshModels();
      const selectedModel = {
        id: 'gmodel',
        name: 'GLM-5.3',
        family: 'qoder',
        version: 'gmodel',
        maxInputTokens: 391_808,
        maxOutputTokens: 8_192,
        isBYOK: true,
        isUserSelectable: true,
        capabilities: { toolCalling: true, imageInput: true },
      };

      await withConfig({ modelOverrides: {} }, async () => {
        const request = response(provider, userMessages('default config'), {
          tools: [],
        }, activeToken, selectedModel);
        await request.promise;
        const records = fake.readRecords(recordFile)
          .filter((record) => record.args.includes('--context-window'));
        const record = records.at(-1);
        assert.ok(record);
        assert.equal(record.args[record.args.indexOf('--context-window') + 1], '1000000');
        assert.equal(record.args[record.args.indexOf('--reasoning-effort') + 1], 'max');
        assert.equal(record.args[record.args.indexOf('--thinking') + 1], 'adaptive');
      });
      provider.dispose();
    });
  } finally {
    rmFake(fake);
  }
});

test('fetches live usage through the SDK, caches it, emits events, and falls back cleanly', async () => {
  const fake = createFakeQoderCli();
  const recordFile = join(fake.dir, 'usage-provider.jsonl');
  const logs = [];
  let now = 50_000;
  try {
    const env = { ...process.env, FAKE_QODER_ARGS_FILE: recordFile };
    const client = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => env,
      now: () => now,
    });
    const provider = new QoderModelProvider(
      { async get() { return 'fixture-pat'; } },
      (line) => logs.push(line),
      client,
      { now: () => now },
    );
    let usageEvents = 0;
    provider.onDidChangeUsage(() => { usageEvents += 1; });
    const usageRequests = () => fake.readRecords(recordFile)
      .filter((record) => record.event === 'request' && record.subtype === 'daemon.get_usage_info').length;

    const snapshot = await provider.fetchUsageSnapshot();
    assert.equal(snapshot?.source, 'organization');
    assert.equal(snapshot?.primary?.remaining, 8498);
    assert.equal(provider.getUsageSnapshot(), snapshot);
    assert.equal(usageEvents, 1);
    assert.equal(usageRequests(), 1);

    assert.equal(await provider.fetchUsageSnapshot(), snapshot);
    assert.equal(usageRequests(), 1);
    assert.equal(usageEvents, 1);

    await provider.refreshUsage({ force: true });
    assert.equal(usageRequests(), 2);
    assert.equal(usageEvents, 2);

    provider.resetCredits();
    assert.equal(provider.getUsageSnapshot(), undefined);
    assert.equal(usageEvents, 3);
    assert.equal(logs.join('\n').includes('fixture-pat'), false);
    provider.dispose();

    const failingLogs = [];
    const failingClient = new QoderCliClient({
      configuredPath: () => fake.cliPath,
      env: () => ({ ...env, FAKE_QODER_SDK_FAIL_METHODS: 'get_usage_info' }),
    });
    const failingProvider = new QoderModelProvider(
      { async get() { return undefined; } },
      (line) => failingLogs.push(line),
      failingClient,
    );
    assert.equal(await failingProvider.fetchUsageSnapshot(), undefined);
    assert.equal(failingProvider.getUsageSnapshot(), undefined);
    assert.ok(failingLogs.some((line) => line.includes('usage_unavailable')));
    failingProvider.dispose();
  } finally {
    rmFake(fake);
  }
});
