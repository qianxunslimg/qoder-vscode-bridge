import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import '../scripts/vscode-mock-require.cjs';

const require = createRequire(import.meta.url);
const vscode = require('vscode');
const {
  createTodoSyncCall,
  inspectTodoState,
  todoPromptContext,
  todoSyncResult,
  withoutTodoSync,
} = await import('../out/todoSync.js');
const { messagesToPrompt } = await import('../out/messageAdapter.js');
const { QoderModelProvider } = await import('../out/provider.js');

const initial = [
  { id: 1, title: 'Inspect the old startup', status: 'completed' },
  { id: 2, title: 'Compare platform coverage', status: 'in-progress' },
  { id: 3, title: 'Report the differences', status: 'not-started' },
];
const finished = initial.map((todo) => ({ ...todo, status: 'completed' }));
const user = (text) => ({
  role: vscode.LanguageModelChatMessageRole.User,
  content: [new vscode.LanguageModelTextPart(text)],
});
const assistantCall = (callId, todoList) => ({
  role: vscode.LanguageModelChatMessageRole.Assistant,
  content: [new vscode.LanguageModelToolCallPart(callId, 'manage_todo_list', { todoList })],
});
const toolResult = (callId, text = 'Successfully wrote todo list') => ({
  role: vscode.LanguageModelChatMessageRole.User,
  content: [new vscode.LanguageModelToolResultPart(callId, [new vscode.LanguageModelTextPart(text)])],
});
function envelope(todos, request = 'Is time synchronization configured?') {
  const marks = { completed: 'x', 'in-progress': '-', 'not-started': ' ' };
  return `<context>\n<todoList>\n# Todo List\n\n${todos.map((todo) =>
    `- [${marks[todo.status]}] ${todo.title}`).join('\n')}\n</todoList>\n</context>\n<userRequest>${request}</userRequest>`;
}
function history() {
  return [
    user('Compare the startup implementations.'),
    assistantCall('qoder-native-plan', initial), toolResult('qoder-native-plan'),
    assistantCall('qoder-native-done', finished), toolResult('qoder-native-done'),
  ];
}
const model = {
  id: 'ultimate', name: 'Ultimate', maxInputTokens: 100_000, maxOutputTokens: 8_000,
  capabilities: { toolCalling: true },
};
const options = {
  tools: [{ name: 'manage_todo_list', description: 'Manage the task list.', inputSchema: { type: 'object' } }],
  toolMode: undefined,
};
const token = { isCancellationRequested: false, onCancellationRequested() { return { dispose() {} }; } };
const provider = () => new QoderModelProvider({ async get() { return 'fixture-token'; } });
const request = (p, messages, output, opts = options, requestToken = token) =>
  p.provideLanguageModelChatResponse(model, messages, opts, { report(part) { output.push(part); } }, requestToken);

// Copilot's extension-contributed endpoint accepts text or tool calls from
// this invocation, not text emitted in an earlier tool-loop round.
function hostResponseType(parts) {
  const text = parts.filter((part) => part instanceof vscode.LanguageModelTextPart)
    .map((part) => part.value).join('');
  const toolCalls = parts.filter((part) => part instanceof vscode.LanguageModelToolCallPart);
  return text || toolCalls.length > 0 ? 'success' : 'unknown';
}

test('recovers the latest acknowledged Todo when host history rendering restores an old snapshot', () => {
  const state = inspectTodoState([...history(), user(envelope(initial))]);
  assert.deepEqual(state.confirmed, finished);
  assert.deepEqual(state.restore, finished);
  assert.equal(state.writtenThisTurn, undefined);
});

test('does not treat attempted, failed, or denied Todo writes as confirmed', () => {
  for (const failure of ['Error: No session resource available', 'Tool execution was denied']) {
    const state = inspectTodoState([
      user('Inspect the startup.'), assistantCall('qoder-native-plan', initial), toolResult('qoder-native-plan'),
      assistantCall('qoder-native-failed', finished), toolResult('qoder-native-failed', failure),
    ]);
    assert.deepEqual(state.confirmed, initial);
  }
  assert.deepEqual(inspectTodoState([...history().slice(0, 3), assistantCall('qoder-native-pending', finished)]).confirmed, initial);
});

test('respects clear actions, changed host plans, and a deliberate new model plan', () => {
  assert.equal(inspectTodoState([...history(), user('Hello')]).restore, undefined);
  const newPlan = [{ id: 1, title: 'Inspect the new feature', status: 'in-progress' }];
  assert.equal(inspectTodoState([...history(), user(envelope(newPlan))]).restore, undefined);
  const restarted = inspectTodoState([
    ...history(), user('Run these tasks again'),
    assistantCall('qoder-native-new-plan', initial), toolResult('qoder-native-new-plan'),
  ]);
  assert.deepEqual(restarted.confirmed, initial);
  assert.deepEqual(restarted.writtenThisTurn, initial);
});

test('keeps the latest confirmed tasks in rebuilt prompts without retaining old tool output', () => {
  const prompt = messagesToPrompt([...history(), user(envelope(initial))], { maxPromptChars: 200 });
  assert.match(prompt, /\[Task state\]/);
  assert.match(prompt, /- \[x\] Report the differences/);
  assert.doesNotMatch(prompt, /- \[-\] Compare platform coverage/);
  assert.doesNotMatch(prompt, /Successfully wrote todo list/);
  assert.match(prompt, /Is time synchronization configured/);
});

test('restores stale host Todos once before starting Qoder and preserves the original image request', async () => {
  const p = provider();
  const current = user(envelope(initial));
  const image = new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png');
  current.content.push(image);
  const visionModel = { ...model, capabilities: { ...model.capabilities, imageInput: true } };
  const messages = [...history(), current];
  const output = [];
  let starts = 0;
  p.startNativeSession = async (...args) => {
    starts += 1;
    assert.equal(args[5].at(-1), current);
    assert.ok(args[5].at(-1).content.includes(image));
    assert.equal(args[5].length, messages.length);
  };
  try {
    await p.provideLanguageModelChatResponse(visionModel, messages, options, { report(part) { output.push(part); } }, token);
    assert.equal(starts, 0);
    assert.equal(output.length, 1);
    const sync = output[0];
    assert.equal(sync.name, 'manage_todo_list');
    assert.deepEqual(sync.input.todoList, finished);
    await p.provideLanguageModelChatResponse(visionModel, [
      ...messages,
      { role: vscode.LanguageModelChatMessageRole.Assistant, content: [sync] },
      toolResult(sync.callId),
    ], options, { report() { assert.fail('must not repeat the recovery call'); } }, token);
    assert.equal(starts, 1);
  } finally { p.dispose(); }
});

test('finishes a completed Todo task with the model answer and no redundant post-answer tool call', async () => {
  const p = provider();
  const output = [];
  const callId = 'qoder-native-final-read';
  const read = new vscode.LanguageModelToolCallPart(callId, 'read_file', { filePath: 'README.md' });
  const messages = [...history(),
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [read] }, toolResult(callId, 'file contents'),
  ];
  let continued = 0;
  p.nativeSessions.set(callId, {
    invocation: { callId, name: read.name, input: read.input },
    session: {
      async continueWithToolResult(_result, progress) {
        continued += 1;
        progress.report(new vscode.LanguageModelTextPart('The comparison is complete.'));
        return { kind: 'done' };
      },
      async close() {}, async cancel() {},
    },
  });
  try {
    await request(p, messages, output);
    assert.equal(continued, 1);
    assert.equal(output[0].value, 'The comparison is complete.');
    assert.equal(output.length, 1);
    assert.equal(hostResponseType(output), 'success');
    assert.equal(p.nativeSessions.size, 0);
  } finally { p.dispose(); }
});

test('a legacy final-sync result returns a nonempty terminal response instead of triggering host retries', async () => {
  const { createTodoSyncCall } = await import('../out/todoSync.js');
  const sync = createTodoSyncCall(finished, 'finish');
  const messages = [...history(), {
    role: vscode.LanguageModelChatMessageRole.Assistant,
    content: [new vscode.LanguageModelTextPart('All three tasks are complete.'), sync],
  }, toolResult(sync.callId)];
  const p = provider();
  p.startNativeSession = async () => { assert.fail('must not restart Qoder'); };
  const rounds = [];
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const output = [];
      await request(p, messages, output);
      const type = hostResponseType(output);
      rounds.push(type);
      if (type === 'success') break;
    }
    assert.deepEqual(rounds, ['success']);
  } finally { p.dispose(); }
});

test('does not auto-complete an unfinished task when the answer ends', async () => {
  const p = provider();
  const callId = 'qoder-native-read-pending';
  const messages = history().slice(0, 3);
  messages.push({ role: vscode.LanguageModelChatMessageRole.Assistant,
    content: [new vscode.LanguageModelToolCallPart(callId, 'read_file', {})] }, toolResult(callId, 'file contents'));
  p.nativeSessions.set(callId, {
    invocation: { callId, name: 'read_file', input: {} },
    session: {
      async continueWithToolResult(_result, progress) {
        progress.report(new vscode.LanguageModelTextPart('Only the first task is complete.'));
        return { kind: 'done' };
      },
      async close() {}, async cancel() {},
    },
  });
  const output = [];
  try {
    await request(p, messages, output);
    assert.ok(output.every((part) => !(part instanceof vscode.LanguageModelToolCallPart)));
    assert.equal(hostResponseType(output), 'success');
    assert.deepEqual(inspectTodoState(messages).confirmed, initial);
  } finally { p.dispose(); }
});

test('does not synchronize another conversation, a disabled tool, or a cancelled request', async () => {
  for (const scenario of ['another-chat', 'disabled', 'cancelled']) {
    const p = provider();
    let starts = 0;
    p.startNativeSession = async () => { starts += 1; };
    const messages = scenario === 'another-chat' ? [user(envelope(initial))] : [...history(), user(envelope(initial))];
    const enabled = scenario === 'disabled' ? { tools: [{ name: 'read_file', description: 'Read a file.' }] } : options;
    const output = [];
    try {
      if (scenario === 'cancelled') {
        await assert.rejects(request(p, messages, output, enabled, { ...token, isCancellationRequested: true }), /cancel/i);
        assert.equal(starts, 0);
      } else {
        await request(p, messages, output, enabled);
        assert.equal(starts, 1);
      }
      assert.deepEqual(output, []);
    } finally { p.dispose(); }
  }
});

test('accepts a successful clear and ignores malformed or explicitly failed snapshots', () => {
  assert.deepEqual(inspectTodoState([
    ...history(), assistantCall('qoder-native-clear', []), toolResult('qoder-native-clear'),
  ]).confirmed, []);
  for (const invalid of [
    [{ id: 1, title: 'Invalid status', status: 'done' }],
    [{ id: 1, title: 'Duplicate', status: 'completed' }, { id: 1, title: 'Duplicate', status: 'completed' }],
    [{ id: 0, title: 'Invalid id', status: 'completed' }],
    [{ id: 1, title: 'Bad\nTitle', status: 'completed' }],
    Array.from({ length: 101 }, (_, index) => ({
      id: index + 1,
      title: `Task ${index + 1}`,
      status: 'not-started',
    })),
  ]) {
    assert.deepEqual(inspectTodoState([
      ...history(), assistantCall('qoder-native-invalid', invalid), toolResult('qoder-native-invalid'),
    ]).confirmed, finished);
  }
  const failed = toolResult('qoder-native-failed');
  failed.content[0].content.push({ isError: true });
  assert.deepEqual(inspectTodoState([
    ...history().slice(0, 3), assistantCall('qoder-native-failed', finished), failed,
  ]).confirmed, initial);
});

test('does not loop on a failed restore or restart the model after a failed final sync', async () => {
  const { createTodoSyncCall } = await import('../out/todoSync.js');
  for (const phase of ['restore', 'finish']) {
    const p = provider();
    let starts = 0;
    p.startNativeSession = async () => { starts += 1; };
    const sync = createTodoSyncCall(finished, phase);
    const messages = [...history(), user(envelope(initial)),
      { role: vscode.LanguageModelChatMessageRole.Assistant, content: [sync] },
      toolResult(sync.callId, 'Error: Tool was disabled'),
    ];
    const output = [];
    try {
      await request(p, messages, output);
      assert.equal(starts, phase === 'restore' ? 1 : 0);
      assert.ok(output.every((part) => part instanceof vscode.LanguageModelTextPart));
      if (phase === 'finish') assert.match(output[0].value, /同步失败/);
    } finally { p.dispose(); }
  }
});

test('does not issue a final sync when the SDK errors or is cancelled', async () => {
  for (const scenario of ['error', 'cancelled']) {
    const p = provider();
    const requestToken = { ...token };
    const callId = 'qoder-native-last-read';
    const messages = [...history(), {
      role: vscode.LanguageModelChatMessageRole.Assistant,
      content: [new vscode.LanguageModelToolCallPart(callId, 'read_file', {})],
    }, toolResult(callId, 'read output')];
    p.nativeSessions.set(callId, {
      invocation: { callId, name: 'read_file', input: {} },
      session: {
        async continueWithToolResult() {
          if (scenario === 'error') throw new Error('SDK failed');
          requestToken.isCancellationRequested = true;
          return { kind: 'done' };
        },
        async close() {}, async cancel() {},
      },
    });
    const output = [];
    try {
      const pending = request(p, messages, output, options, requestToken);
      if (scenario === 'error') await assert.rejects(pending, /SDK failed/);
      else await pending;
      assert.deepEqual(output, []);
    } finally { p.dispose(); }
  }
});

test('bounds oversized Todo context and returns no unbounded task prompt', () => {
  const many = Array.from({ length: 30 }, (_, index) => ({
    id: index + 1,
    title: `Task ${index + 1} ${'detail '.repeat(80)}`.trim(),
    status: 'completed',
  }));
  const bounded = todoPromptContext([user(envelope(many))]);
  assert.ok(bounded.length <= 12_000);
  assert.match(bounded, /- \[x\] Task 1 /);
  assert.match(bounded, /more tasks omitted/);
  assert.doesNotMatch(bounded, /Task 30 /);

  const hugeBody = Array.from({ length: 40 }, (_, index) => ({
    id: index + 1,
    title: `Huge ${index + 1} ${'x'.repeat(900)}`,
    status: 'not-started',
  }));
  assert.equal(todoPromptContext([user(envelope(hugeBody))]), '');

  const paddedContext = `<context>${'x'.repeat(33_000)}<todoList>\n- [x] Too big\n</todoList></context><userRequest>Hello</userRequest>`;
  assert.equal(todoPromptContext([user(paddedContext)]), '');
});

test('preserves message fields while removing Todo sync parts', () => {
  const sync = createTodoSyncCall(finished, 'restore');
  const onlySync = createTodoSyncCall(initial, 'finish');
  const messages = [
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: 'host-user',
      content: [new vscode.LanguageModelTextPart('hello')],
    },
    {
      role: vscode.LanguageModelChatMessageRole.Assistant,
      name: 'qoder-assistant',
      content: [new vscode.LanguageModelTextPart('Syncing.'), sync],
    },
    {
      role: vscode.LanguageModelChatMessageRole.Assistant,
      name: 'qoder-only-sync',
      content: [onlySync],
    },
    toolResult(sync.callId),
  ];

  const cleaned = withoutTodoSync(messages);
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[0].role, vscode.LanguageModelChatMessageRole.User);
  assert.equal(cleaned[0].name, 'host-user');
  assert.equal(cleaned[1].role, vscode.LanguageModelChatMessageRole.Assistant);
  assert.equal(cleaned[1].name, 'qoder-assistant');
  assert.equal(cleaned[1].content.length, 1);
  assert.ok(cleaned[1].content[0] instanceof vscode.LanguageModelTextPart);
  assert.equal(cleaned[1].content[0].value, 'Syncing.');
});

test('ignores malformed Todo sync call ids and reports success accurately', () => {
  const sync = createTodoSyncCall(finished, 'finish');
  const ok = todoSyncResult([
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [sync] },
    toolResult(sync.callId),
  ]);
  assert.deepEqual(ok, { phase: 'finish', success: true });

  assert.deepEqual(todoSyncResult([
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [sync] },
    toolResult(sync.callId, 'Error: No session resource available'),
  ]), { phase: 'finish', success: false });

  const malformedId = 'qoder-todo-sync-restore-not-a-uuid';
  assert.equal(todoSyncResult([
    assistantCall(malformedId, finished),
    toolResult(malformedId),
  ]), undefined);

  const mismatched = createTodoSyncCall(finished, 'restore');
  assert.equal(todoSyncResult([
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [sync] },
    toolResult(mismatched.callId),
  ]), undefined);
});

test('mixed callback messages do not overwrite a user Todo reset or envelope', () => {
  const messages = [
    ...history(),
    user(envelope(initial)),
    {
      role: vscode.LanguageModelChatMessageRole.User,
      content: [
        new vscode.LanguageModelTextPart('Host tool completed.'),
        new vscode.LanguageModelToolResultPart('qoder-native-other', [
          new vscode.LanguageModelTextPart('ok'),
        ]),
      ],
    },
  ];
  const state = inspectTodoState(messages);
  assert.deepEqual(state.confirmed, finished);
  assert.deepEqual(state.restore, finished);
  assert.equal(state.writtenThisTurn, undefined);
});
