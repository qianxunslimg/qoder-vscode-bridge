import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import '../scripts/vscode-mock-require.cjs';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const vscode = require('vscode');
const sdk = require('@qoder-ai/qoder-agent-sdk');
const originalLoad = Module._load;
let makeQuery;

Module._load = function loadWithFakeQuery(request, parent, isMain) {
  if (request === '@qoder-ai/qoder-agent-sdk') {
    return { ...sdk, query: (...args) => makeQuery(...args) };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { QoderModelProvider } = await import('../out/provider.js');
const { NativeQoderSession } = await import('../out/nativeToolLoop.js');
Module._load = originalLoad;

const model = {
  id: 'ultimate',
  name: 'Ultimate',
  maxInputTokens: 100_000,
  maxOutputTokens: 8_000,
  isBYOK: true,
  isUserSelectable: true,
  capabilities: { toolCalling: true },
};

const messages = [{
  role: vscode.LanguageModelChatMessageRole.User,
  content: [new vscode.LanguageModelTextPart('Explain this.')],
}];

const token = {
  isCancellationRequested: false,
  onCancellationRequested() {
    return { dispose() {} };
  },
};

function request(provider, output, requestToken = token) {
  return provider.provideLanguageModelChatResponse(
    model,
    messages,
    { tools: [] },
    { report(part) { output.push(part); } },
    requestToken,
  );
}

async function raceWithTimeout(promise, timeoutMs) {
  let timeout;
  try {
    return await Promise.race([
      promise.then(() => 'completed', (error) => error),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve('timed out'), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

test('text-only fallback completes when the SDK emits a result but leaves its stream open', async () => {
  let nextCalls = 0;
  let closeCalls = 0;
  const query = {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      nextCalls += 1;
      if (nextCalls === 1) {
        return {
          done: false,
          value: { type: 'result', subtype: 'success', result: 'finished', errors: [] },
        };
      }
      return new Promise(() => {});
    },
    async close() { closeCalls += 1; },
    async interrupt() {},
  };
  makeQuery = () => query;
  const provider = new QoderModelProvider({ async get() { return 'fake-token'; } });
  const output = [];

  const outcome = await raceWithTimeout(request(provider, output), 100);

  assert.equal(outcome, 'completed');
  assert.equal(nextCalls, 1);
  assert.equal(closeCalls, 1);
  assert.ok(output.some((part) => part.value === 'finished'));
  provider.dispose();
});

test('routes privacy-filtered lifecycle diagnostics to the extension log writer', async () => {
  makeQuery = () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'result', subtype: 'success', result: 'finished', errors: [] };
    },
    async close() {},
  });
  const logs = [];
  const provider = new QoderModelProvider({ async get() { return 'fixture-secret'; } }, (line) => logs.push(line));
  try {
    await request(provider, []);
    assert.ok(logs.some((line) => line.includes('request_started')));
    assert.ok(logs.every((line) => !line.includes('fixture-secret') && !line.includes('Explain this.')));
  } finally { provider.dispose(); }
});

test('text-only fallback does not wait forever when SDK close never settles', async () => {
  let closeCalls = 0;
  let nextCalls = 0;
  const query = {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      nextCalls += 1;
      if (nextCalls > 1) {
        return { done: true };
      }
      return {
        done: false,
        value: { type: 'result', subtype: 'success', result: 'finished', errors: [] },
      };
    },
    async close() {
      closeCalls += 1;
      return new Promise(() => {});
    },
    async interrupt() {},
  };
  makeQuery = () => query;
  const provider = new QoderModelProvider({ async get() { return 'fake-token'; } });
  const output = [];

  const outcome = await raceWithTimeout(request(provider, output), 4_500);

  assert.equal(outcome, 'completed');
  assert.equal(closeCalls, 1);
  assert.ok(output.some((part) => part.value === 'finished'));
  provider.dispose();
});

test('text-only fallback cancellation exits a stalled SDK read promptly', async () => {
  let closeCalls = 0;
  let cancelListener;
  const cancellingToken = {
    isCancellationRequested: false,
    onCancellationRequested(listener) {
      cancelListener = listener;
      return { dispose() {} };
    },
  };
  makeQuery = () => ({
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise(() => {}); },
    async close() { closeCalls += 1; },
  });
  const provider = new QoderModelProvider({ async get() { return 'fake-token'; } });
  const output = [];
  const pending = request(provider, output, cancellingToken);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof cancelListener, 'function');

  cancellingToken.isCancellationRequested = true;
  cancelListener();
  const outcome = await raceWithTimeout(pending, 100);

  assert.ok(outcome instanceof Error, String(outcome));
  assert.equal(closeCalls, 1);
  provider.dispose();
});

test('native session isolates its MCP tools from local Qoder settings', async () => {
  let queryOptions;
  makeQuery = ({ options }) => {
    queryOptions = options;
    return {
      [Symbol.asyncIterator]() { return this; },
      async next() { return { done: true }; },
      async close() {},
    };
  };
  const session = new NativeQoderSession({
    pat: 'fake-token',
    cwd: process.cwd(),
    model: 'ultimate',
    maxTurns: 3,
    prompt: 'hello',
    nativeTools: [],
  });

  assert.deepEqual(queryOptions.tools, []);
  assert.deepEqual(queryOptions.settingSources, []);
  assert.equal(queryOptions.strictMcpConfig, true);
  assert.deepEqual(queryOptions.allowedMcpServerNames, ['qoder-vscode-bridge']);
  assert.deepEqual(Object.keys(queryOptions.mcpServers), ['qoder-vscode-bridge']);
  await session.close();
});

test('a rebuilt native Todo session ends with its SDK answer instead of an extra tool callback', async () => {
  const todoList = [{ id: 1, title: 'Read the package manifest', status: 'completed' }];
  const todoCall = new vscode.LanguageModelToolCallPart('qoder-native-todo', 'manage_todo_list', { todoList });
  const readCall = new vscode.LanguageModelToolCallPart('qoder-native-read', 'read_file', { filePath: 'README.md' });
  const messages = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Read and summarize the plugin.')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [todoCall] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(todoCall.callId,
      [new vscode.LanguageModelTextPart('Successfully wrote todo list')])] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [readCall] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(readCall.callId,
      [new vscode.LanguageModelTextPart('Plugin documentation')])] },
  ];
  makeQuery = () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'All requested work is complete.' } } };
      yield { type: 'result', subtype: 'success', result: 'All requested work is complete.', errors: [] };
    },
    async close() {},
  });
  const provider = new QoderModelProvider({ async get() { return 'fixture-token'; } });
  const output = [];
  try {
    await provider.provideLanguageModelChatResponse(model, messages, {
      tools: [{ name: 'manage_todo_list', description: 'Manage the todo list.', inputSchema: { type: 'object' } }],
    }, { report(part) { output.push(part); } }, token);
    assert.deepEqual(output.map((part) => part.value), ['All requested work is complete.']);
    assert.ok(output.every((part) => part instanceof vscode.LanguageModelTextPart));
    assert.equal(provider.nativeSessions.size, 0);
  } finally { provider.dispose(); }
});

test('rebuilds a lost native session with the late tool result and the current user image', async () => {
  const callId = 'qoder-native-expired';
  const requestMessages = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [
      new vscode.LanguageModelTextPart('Analyze the image and the command result.'),
      new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png'),
    ] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [
      new vscode.LanguageModelToolCallPart(callId, 'run_in_terminal', { command: 'printf fixture' }),
    ] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [
      new vscode.LanguageModelToolResultPart(callId, [new vscode.LanguageModelTextPart('LATE_RESULT_FIXTURE')]),
    ] },
  ];
  let capturedPrompt;
  makeQuery = ({ prompt }) => {
    capturedPrompt = prompt;
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'result', subtype: 'success', result: 'Recovered.', errors: [] };
      },
      async close() {},
    };
  };
  const provider = new QoderModelProvider({ async get() { return 'fixture-token'; } });
  const output = [];
  try {
    await provider.provideLanguageModelChatResponse(
      { ...model, capabilities: { toolCalling: true, imageInput: true } }, requestMessages,
      { tools: [{ name: 'run_in_terminal', description: 'Run commands.', inputSchema: { type: 'object' } }] },
      { report(part) { output.push(part); } }, token,
    );
    const sent = [];
    for await (const part of capturedPrompt) sent.push(part);
    const content = sent[0].message.content;
    assert.match(content.find((part) => part.type === 'text').text, /LATE_RESULT_FIXTURE/);
    assert.equal(content.find((part) => part.type === 'image').source.data, Buffer.from([1, 2, 3]).toString('base64'));
    assert.equal(output.map((part) => part.value).join(''), 'Recovered.');
  } finally { provider.dispose(); }
});

test('reuses the last completed host result if recovery immediately repeats the same tool call', async () => {
  const previousCall = new vscode.LanguageModelToolCallPart('qoder-native-late', 'run_in_terminal', { command: 'echo fixture' });
  const history = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Run the command.')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [previousCall] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(previousCall.callId,
      [new vscode.LanguageModelTextPart('PREVIOUS_RESULT')])] },
  ];
  let replayed;
  makeQuery = ({ options }) => {
    const proxy = options.tools.find((name) => name.endsWith('_run_in_terminal'));
    const handler = options.mcpServers['qoder-vscode-bridge'].instance._registeredTools[proxy].handler;
    const iterator = (async function* () {
      const input = { command: 'echo fixture' };
      const pending = handler(input, {});
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'repeat', name: proxy, input }] } };
      replayed = await pending;
      yield { type: 'result', subtype: 'success', result: 'Completed.', errors: [] };
    })();
    return { [Symbol.asyncIterator]() { return iterator; }, async close() {} };
  };
  const provider = new QoderModelProvider({ async get() { return 'fixture-token'; } });
  const output = [];
  try {
    await provider.provideLanguageModelChatResponse(model, history, { tools: [{ name: 'run_in_terminal', description: 'Run a command.', inputSchema: {
      type: 'object', properties: { command: { type: 'string' } }, required: ['command'],
    } }] }, { report(part) { output.push(part); } }, token);
    assert.ok(output.every((part) => !(part instanceof vscode.LanguageModelToolCallPart)));
    assert.match(JSON.stringify(replayed), /PREVIOUS_RESULT/);
    assert.match(JSON.stringify(replayed), /not.*re.?execut/i);
    assert.equal(provider.nativeSessions.size, 0);
  } finally { provider.dispose(); }
});

test('does not suppress a different tool call after recovering a session', async () => {
  const previousCall = new vscode.LanguageModelToolCallPart('qoder-native-late', 'read_file', { filePath: 'one' });
  const history = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Read two files.')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [previousCall] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(previousCall.callId,
      [new vscode.LanguageModelTextPart('FIRST_RESULT')])] },
  ];
  makeQuery = ({ options }) => {
    const proxy = options.tools.find((name) => name.endsWith('_read_file'));
    const handler = options.mcpServers['qoder-vscode-bridge'].instance._registeredTools[proxy].handler;
    const iterator = (async function* () {
      const input = { filePath: 'two' };
      const pending = handler(input, {});
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'different', name: proxy, input }] } };
      await pending;
    })();
    return { [Symbol.asyncIterator]() { return iterator; }, async close() {} };
  };
  const provider = new QoderModelProvider({ async get() { return 'fixture-token'; } });
  const output = [];
  try {
    await provider.provideLanguageModelChatResponse(model, history, { tools: [{ name: 'read_file', description: 'Read file.', inputSchema: {
      type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'],
    } }] }, { report(part) { output.push(part); } }, token);
    const invocation = output.find((part) => part instanceof vscode.LanguageModelToolCallPart);
    assert.equal(invocation?.input.filePath, 'two');
  } finally { provider.dispose(); }
});

test('keeps parallel long tool loops isolated through the provider and MCP boundary', { timeout: 10_000 }, async () => {
  const turnsPerSession = 60;
  const completed = [];
  makeQuery = ({ prompt, options: queryOptions }) => {
    const session = prompt.includes('SESSION_ALPHA') ? 'ALPHA' : 'BETA';
    const proxy = queryOptions.tools.find((name) => name.endsWith('_read_file'));
    const handler = queryOptions.mcpServers['qoder-vscode-bridge'].instance._registeredTools[proxy].handler;
    const iterator = (async function* () {
      for (let index = 0; index < turnsPerSession; index += 1) {
        const input = { filePath: `${session}-${index}` };
        const pending = handler(input, {});
        yield { type: 'assistant', message: { content: [{
          type: 'tool_use', id: `${session}-${index}`, name: proxy, input,
        }] } };
        const result = await pending;
        assert.equal(result.content[0].text, `RESULT-${session}-${index}`);
      }
      completed.push(session);
      yield { type: 'result', subtype: 'success', result: `DONE-${session}`, errors: [] };
    })();
    return { [Symbol.asyncIterator]() { return iterator; }, async close() {} };
  };
  const provider = new QoderModelProvider({ async get() { return 'fixture-token'; } });
  const options = { tools: [{ name: 'read_file', description: 'Read a fixture.', inputSchema: {
    type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'],
  } }] };
  async function run(session) {
    const history = [{ role: vscode.LanguageModelChatMessageRole.User,
      content: [new vscode.LanguageModelTextPart(`SESSION_${session}`)] }];
    for (let index = 0; index <= turnsPerSession; index += 1) {
      const output = [];
      await provider.provideLanguageModelChatResponse(model, history, options, { report(part) { output.push(part); } }, token);
      if (index === turnsPerSession) {
        assert.equal(output.map((part) => part.value).join(''), `DONE-${session}`);
        return;
      }
      const call = output.find((part) => part instanceof vscode.LanguageModelToolCallPart);
      assert.equal(call.name, 'read_file');
      assert.equal(call.input.filePath, `${session}-${index}`);
      history.push({ role: vscode.LanguageModelChatMessageRole.Assistant, content: [call] },
        { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(call.callId,
          [new vscode.LanguageModelTextPart(`RESULT-${session}-${index}`)])] });
    }
  }
  try {
    await Promise.all([run('ALPHA'), run('BETA')]);
    assert.deepEqual(completed.sort(), ['ALPHA', 'BETA']);
    assert.equal(provider.nativeSessions.size, 0);
  } finally { provider.dispose(); }
});
