import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FAKE_SCRIPT = String.raw`
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const env = process.env;

function appendRecord(record) {
  if (!env.FAKE_QODER_ARGS_FILE) return;
  try {
    appendFileSync(env.FAKE_QODER_ARGS_FILE, JSON.stringify({
      hasPat: Boolean(env.QODER_PERSONAL_ACCESS_TOKEN),
      ...record,
    }) + '\n');
  } catch {
    // ignore test recording errors
  }
}

function printStatus() {
  if (env.FAKE_QODER_STATUS_EXIT) {
    process.stderr.write(env.FAKE_QODER_STATUS_STDERR || 'status failed\n');
    process.exit(Number(env.FAKE_QODER_STATUS_EXIT));
  }
  const payload = env.FAKE_QODER_STATUS_JSON || JSON.stringify({
    logged_in: true,
    version: '1.1.109',
    auth_source: 'local',
    account_type: 'enterprise',
    login_method: 'browser',
    user_type: 'enterprise',
    username: 'tester',
    email: 'tester@example.com',
  });
  process.stdout.write(payload + '\n');
}

function printModels() {
  if (env.FAKE_QODER_MODELS_EXIT) {
    process.stderr.write(env.FAKE_QODER_MODELS_STDERR || 'models failed\n');
    process.exit(Number(env.FAKE_QODER_MODELS_EXIT));
  }
  const output = env.FAKE_QODER_MODELS
    ? env.FAKE_QODER_MODELS
    : ['MODEL', 'Auto', 'Ultimate', 'Fast', 'Efficient', 'Qwen3.8-Max'].join('\n');
  process.stdout.write(output + '\n');
}


if (args.includes('--sdk')) {
  appendRecord({ args, cwd: process.cwd(), sdk: true, event: 'spawn' });
  if (env.FAKE_QODER_SDK_UNSUPPORTED === '1' || env.FAKE_QODER_SDK_FAIL_INIT === '1') {
    process.stderr.write(env.FAKE_QODER_SDK_STDERR || 'sdk unsupported\n');
    process.exit(Number(env.FAKE_QODER_SDK_EXIT || '2'));
  }
  const defaultModels = [
    {
      value: 'auto',
      modelId: 'auto',
      displayName: 'Auto',
      descriptionEn: 'Automatic model routing',
      isVl: true,
      isReasoning: false,
      priceFactor: 0.3,
      maxInputTokens: 200000,
      availableContextWindows: [200000, 400000, 1000000],
      defaultContextWindow: 200000,
      isDefault: true,
      isEnabled: true,
      efforts: [],
    },
    {
      value: 'gmodel',
      modelId: 'gmodel',
      displayName: 'GLM-5.3',
      descriptionEn: 'General reasoning model',
      isVl: true,
      isReasoning: true,
      priceFactor: 0.8,
      maxInputTokens: 180000,
      availableContextWindows: [200000, 400000, 1000000],
      defaultContextWindow: 200000,
      isEnabled: true,
      efforts: ['high', 'low', 'max'],
      defaultEffort: 'high',
      supportsDisabled: true,
      tags: ['reasoning'],
    },
    {
      value: 'eff',
      modelId: 'eff',
      displayName: 'Efficient',
      descriptionEn: 'Included free model',
      isVl: false,
      isReasoning: false,
      priceFactor: 0,
      isFree: true,
      maxInputTokens: 200000,
      availableContextWindows: [200000],
      defaultContextWindow: 200000,
      isEnabled: true,
      efforts: [],
    },
  ];
  const defaultUsage = {
    usage: {
      userType: 'enterprise',
      expiresAt: 1893456000000,
      totalUsagePercentage: 15.02,
      orgResourcePackage: {
        used: 1502,
        cap: 10000,
        remaining: 8498,
        percentage: 15.02,
        unit: 'credits',
      },
    },
    session: { total_credits: 12.5, model_usage: {} },
  };
  const respond = (requestId, payload) => {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: payload },
    }) + '\n');
  };
  const fail = (requestId, code, message) => {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'error', request_id: requestId, error: message, code },
    }) + '\n');
  };
  let buffer = '';
  const handleLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || message.type !== 'control_request') return;
    if (env.FAKE_QODER_SDK_HANG === '1') return;
    const id = String(message.request_id || '');
    const request = message.request && typeof message.request === 'object' ? message.request : {};
    const subtype = request.subtype;
    const auth = request.auth && typeof request.auth === 'object' ? request.auth : {};
    appendRecord({
      args,
      cwd: process.cwd(),
      sdk: true,
      event: 'request',
      subtype,
      authType: auth.type,
      hasAccessToken: Boolean(auth.accessToken),
      fetchStrategy: request.fetchStrategy,
    });
    if (subtype === 'daemon.initialize') {
      if (env.FAKE_QODER_SDK_FAIL_METHODS === 'initialize') {
        fail(id, 'UNSUPPORTED', 'sdk initialize unsupported');
        return;
      }
      respond(id, {
        daemon_protocol_version: 2,
        daemon_version: env.FAKE_QODER_VERSION || '1.1.109',
        capabilities: ['multi_session_v2'],
      });
      return;
    }
    if (subtype === 'daemon.get_models') {
      if (env.FAKE_QODER_SDK_FAIL_METHODS === 'get_models') {
        fail(id, 'UNAVAILABLE', 'models unavailable');
        return;
      }
      const models = env.FAKE_QODER_SDK_MODELS_JSON
        ? JSON.parse(env.FAKE_QODER_SDK_MODELS_JSON)
        : defaultModels;
      respond(id, { models });
      return;
    }
    if (subtype === 'daemon.get_usage_info') {
      if (env.FAKE_QODER_SDK_FAIL_METHODS === 'get_usage_info') {
        fail(id, 'UNAVAILABLE', 'usage unavailable');
        return;
      }
      const usage = env.FAKE_QODER_SDK_USAGE_JSON
        ? JSON.parse(env.FAKE_QODER_SDK_USAGE_JSON)
        : defaultUsage;
      respond(id, usage);
      return;
    }
    if (subtype === 'daemon.shutdown') {
      respond(id, { ok: true });
      setTimeout(() => process.exit(0), 5);
      return;
    }
    fail(id, 'UNKNOWN_METHOD', 'unknown method');
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) handleLine(line);
      newline = buffer.indexOf('\n');
    }
  });
  if (env.FAKE_QODER_SDK_HANG === '1') {
    if (env.FAKE_QODER_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => {});
    else process.on('SIGTERM', () => process.exit(143));
    setInterval(() => {}, 1000);
  } else {
    process.stdin.on('end', () => process.exit(0));
  }
  await new Promise(() => {});
}

const helpText = [
  'Usage: qodercli [options]',
  '  --input-format <format>',
  '  --output-format <format>',
  '  --include-partial-messages',
  '  --thinking <mode>',
  '  --thinking-budget <tokens>',
  '  --reasoning-effort <level>',
  '  --context-window <size>',
  '  --no-session-persistence',
  '  --tools <tools>',
  '  --strict-mcp-config',
  '  --mcp-config <json>',
  '  --allowed-mcp-server-names <names>',
  '  --setting-sources <sources>',
  '  --settings <json>',
  '  --disallowed-tools <tools>',
].join('\n');

if (args.includes('--version')) {
  appendRecord({ args, cwd: process.cwd() });
  process.stdout.write((env.FAKE_QODER_VERSION || '1.1.109') + '\n');
  process.exit(0);
}
if (args.includes('--bridge-probe-end')) {
  appendRecord({ args, cwd: process.cwd() });
  const unknown = env.FAKE_QODER_REJECT_PARTIAL === '1' ? args[0] : '--bridge-probe-end';
  process.stderr.write("error: unknown option '" + unknown + "'\n");
  process.exit(1);
}
if (args.includes('--help')) {
  appendRecord({ args, cwd: process.cwd() });
  if (args.includes('--include-partial-messages')) {
    if (env.FAKE_QODER_PARTIAL_STDERR) process.stderr.write(env.FAKE_QODER_PARTIAL_STDERR);
    if (env.FAKE_QODER_PARTIAL_EXIT) process.exit(Number(env.FAKE_QODER_PARTIAL_EXIT));
  }
  process.stdout.write(env.FAKE_QODER_HELP || helpText);
  process.exit(0);
}
if (args[0] === 'status') {
  appendRecord({ args, cwd: process.cwd() });
  printStatus();
  process.exit(0);
}
if (args.includes('--list-models')) {
  appendRecord({ args, cwd: process.cwd() });
  printModels();
  process.exit(0);
}

function option(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

appendRecord({ args, cwd: process.cwd() });

const mcpRaw = option('--mcp-config');
let mcpConfig;
if (mcpRaw) {
  try {
    mcpConfig = JSON.parse(mcpRaw);
  } catch {
    mcpConfig = undefined;
  }
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdinText = Buffer.concat(chunks).toString('utf8').trim();
let promptText = '';
let userMessage;
try {
  userMessage = JSON.parse(stdinText.split(/\r?\n/)[0] || '{}');
  const content = userMessage?.message?.content;
  if (typeof content === 'string') promptText = content;
  else if (Array.isArray(content)) {
    promptText = content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
  }
} catch {
  promptText = stdinText;
}

function emit(event) {
  process.stdout.write(JSON.stringify(event) + '\n');
}

const registryTools = env.FAKE_INIT_TOOLS
  ? env.FAKE_INIT_TOOLS.split(',')
  : ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'mcp__fake'];

emit({
  type: 'system',
  subtype: 'init',
  model: option('-m') || 'Fast',
  session_id: 'fake-session',
  tools: registryTools,
});

if (promptText.includes('[FAKE_HANG]')) {
  if (env.FAKE_QODER_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => {});
  else process.on('SIGTERM', () => process.exit(143));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

if (promptText.includes('[FAKE_RESULT_ERROR]')) {
  emit({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['synthetic upstream failure'],
    result: 'synthetic upstream failure',
    total_credits: 0.25,
  });
  process.exit(0);
}

if (promptText.includes('[FAKE_ASSISTANT_BLOCKS]') || option('--include-partial-messages') === undefined) {
  emit({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'assistant-hidden-reasoning' },
        { type: 'text', text: 'assistant-fallback-text' },
      ],
    },
  });
  emit({
    type: 'result',
    subtype: 'success',
    result: env.FAKE_QODER_TEXT || 'assistant-fallback-text',
    total_credits: Number(env.FAKE_QODER_RESULT_CREDITS || '1.5'),
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  process.exit(0);
}

const serverEntry = mcpConfig?.mcpServers ? Object.values(mcpConfig.mcpServers)[0] : undefined;
const exposedTools = Array.isArray(serverEntry?.alwaysAllow) ? serverEntry.alwaysAllow : [];
const shouldCallTool = Boolean(serverEntry?.url && exposedTools.length > 0)
  && !promptText.includes('[FAKE_NO_TOOL]');

emit({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'fake-thinking' } },
});

if (!shouldCallTool) {
  emit({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: env.FAKE_QODER_TEXT || 'fake-text' } },
  });
  emit({
    type: 'result',
    subtype: 'success',
    result: env.FAKE_QODER_TEXT || 'fake-text',
    total_credits: Number(env.FAKE_QODER_RESULT_CREDITS || '1.5'),
    total_cost_usd: 0,
  });
  process.exit(0);
}

const toolName = env.FAKE_TOOL_NAME || exposedTools[0];
const toolArgs = env.FAKE_TOOL_ARGS ? JSON.parse(env.FAKE_TOOL_ARGS) : { message: 'ping' };

async function rpc(id, method, params) {
  const response = await fetch(serverEntry.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(serverEntry.headers || {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

try {
  await rpc(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'fake-qodercli', version: '1.0.0' },
  });
  const callResult = await rpc(2, 'tools/call', { name: toolName, arguments: toolArgs });
  if (callResult.error) throw new Error(callResult.error.message || 'JSON-RPC error');
  const content = callResult.result?.content || [];
  const text = content
    .filter((item) => item?.type === 'text')
    .map((item) => item.text)
    .join('\n');
  const finalText = (env.FAKE_QODER_TOOL_TEXT || 'TOOL_ACK:') + text;
  emit({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: finalText } },
  });
  emit({
    type: 'result',
    subtype: 'success',
    result: finalText,
    total_credits: Number(env.FAKE_QODER_RESULT_CREDITS || '1.5'),
    total_cost_usd: 0,
  });
  process.exit(0);
} catch (error) {
  process.stderr.write(String(error instanceof Error ? error.message : error) + '\n');
  process.exit(1);
}
`;

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function createFakeQoderCli(prefix = 'fake-qodercli-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const scriptPath = join(dir, 'fake-qodercli.mjs');
  const wrapperPath = join(dir, 'qodercli');
  writeFileSync(scriptPath, FAKE_SCRIPT);
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`,
  );
  chmodSync(wrapperPath, 0o755);
  return {
    dir,
    cliPath: wrapperPath,
    scriptPath,
    readRecords(file) {
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}
