import { existsSync, readFileSync } from 'node:fs';
import { QoderCliClient, authCacheKey } from '../out/qoderCli.js';
import { CliSession } from '../out/cliSession.js';

const pat = process.env.QODER_PERSONAL_ACCESS_TOKEN?.trim() || undefined;

function sink() {
  const text = [];
  return {
    text,
    sink: {
      onTextDelta(value) { text.push(value); },
      onThinkingDelta() {},
    },
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readProcArgs(pid) {
  try {
    if (!pid || !existsSync(`/proc/${pid}/cmdline`)) return undefined;
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (args.at(-1) === '') args.pop();
    return args.length > 0 ? args : undefined;
  } catch {
    return undefined;
  }
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function closeSession(session) {
  const pid = session.pid;
  await session.close();
  await delay(100);
  return { pid, alive: isProcessAlive(pid) };
}

const pingTool = {
  name: 'bridge_ping',
  description: 'Ping the VS Code bridge and return the supplied message.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: false,
  },
};

const cliPath = process.env.QODER_CLI_PATH || '/home/plusai/.local/bin/qodercli';
const client = new QoderCliClient({
  configuredPath: () => cliPath,
  env: () => process.env,
});

const resolvedCli = client.resolveCliPath();
const probe = await client.probe();
const status = await client.status({ authKey: authCacheKey(pat) });
if (!status.loggedIn && !pat) {
  throw new Error('qodercli is not logged in; run "qodercli login" or set QODER_PERSONAL_ACCESS_TOKEN.');
}
console.log(`[smoke] cli=${resolvedCli} version=${probe.version} loggedIn=${status.loggedIn} auth=${pat ? 'PAT' : status.authSource || 'local'}`);

let toolSession;
const trackedSessions = [];

try {
  const textSession = new CliSession({
    cliPath: resolvedCli,
    model: 'Fast',
    prompt: 'Reply with exactly this text and nothing else: QODER_BRIDGE_SMOKE_OK',
    authToken: pat,
    capabilities: probe.capabilities,
    env: process.env,
  });
  trackedSessions.push(textSession);
  const textOutput = sink();
  const textBoundary = await textSession.start(textOutput.sink);
  if (textBoundary.kind !== 'done') {
    throw new Error(`Expected text session to finish, got ${textBoundary.kind}`);
  }
  const textReply = (textBoundary.text || textOutput.text.join('')).trim();
  if (!textReply.includes('QODER_BRIDGE_SMOKE_OK')) {
    throw new Error(`Unexpected text smoke reply: ${JSON.stringify(textReply.slice(0, 200))}`);
  }
  const textProcArgs = readProcArgs(textSession.pid);
  if (textProcArgs) {
    if (optionValue(textProcArgs, '--tools') !== '') {
      throw new Error('Text session did not disable built-in tools with --tools ""');
    }
    if (textProcArgs.includes('--mcp-config')) {
      throw new Error('Text-only session unexpectedly received an MCP config');
    }
  }
  console.log(`[smoke] text reply=${JSON.stringify(textReply)} credits=${textBoundary.credits ?? 'n/a'}`);
  const textClosed = await closeSession(textSession);
  if (textClosed.alive) throw new Error(`Text session process ${textClosed.pid} is still alive`);

  toolSession = new CliSession({
    cliPath: resolvedCli,
    model: 'Fast',
    prompt: 'Call the bridge_ping tool exactly once with message "live-mcp". After receiving the tool result, reply with exactly the returned result text and nothing else.',
    nativeTools: [pingTool],
    authToken: pat,
    capabilities: probe.capabilities,
    env: process.env,
  });
  trackedSessions.push(toolSession);
  const firstOutput = sink();
  const firstBoundary = await toolSession.start(firstOutput.sink);
  if (firstBoundary.kind !== 'tool_call') {
    throw new Error(`Expected bridge_ping tool call, got ${firstBoundary.kind}: ${JSON.stringify(firstBoundary.text ?? '').slice(0, 200)}`);
  }
  if (firstBoundary.invocation.name !== 'bridge_ping') {
    throw new Error(`Unexpected tool call name: ${firstBoundary.invocation.name}`);
  }
  if (firstBoundary.invocation.input?.message !== 'live-mcp') {
    throw new Error(`Unexpected bridge_ping input: ${JSON.stringify(firstBoundary.invocation.input)}`);
  }
  if (!toolSession.hasPendingCall(firstBoundary.invocation.callId)) {
    throw new Error('CliSession did not retain the pending loopback MCP tool call');
  }

  const toolProcArgs = readProcArgs(toolSession.pid);
  if (toolProcArgs) {
    if (optionValue(toolProcArgs, '--tools') !== '') {
      throw new Error('Tool session did not disable built-in tools with --tools ""');
    }
    if (!toolProcArgs.includes('--strict-mcp-config')) {
      throw new Error('Tool session is missing --strict-mcp-config');
    }
    if (optionValue(toolProcArgs, '--allowed-mcp-server-names') !== 'qoder-vscode-bridge') {
      throw new Error('Tool session is not restricted to the bridge MCP server');
    }
    const mcpConfig = JSON.parse(optionValue(toolProcArgs, '--mcp-config'));
    const entry = mcpConfig.mcpServers?.['qoder-vscode-bridge'];
    if (!Array.isArray(entry?.alwaysAllow) || entry.alwaysAllow.join(',') !== 'bridge_ping') {
      throw new Error(`Unexpected MCP allowed tools: ${JSON.stringify(entry?.alwaysAllow)}`);
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(String(entry?.url ?? ''))) {
      throw new Error('Loopback MCP server is not bound to 127.0.0.1');
    }
  }

  const secondOutput = sink();
  const doneBoundary = await toolSession.continueWithToolResult({
    callId: firstBoundary.invocation.callId,
    text: `LIVE_PONG:${firstBoundary.invocation.input.message}`,
    isError: false,
  }, secondOutput.sink);
  if (doneBoundary.kind !== 'done') {
    throw new Error(`Tool continuation did not finish: ${doneBoundary.kind}`);
  }
  const toolReply = (doneBoundary.text || secondOutput.text.join('')).trim();
  if (!toolReply.includes('LIVE_PONG:live-mcp')) {
    throw new Error(`Unexpected tool smoke reply: ${JSON.stringify(toolReply.slice(0, 200))}`);
  }
  if (toolSession.hasPendingCall(firstBoundary.invocation.callId)) {
    throw new Error('Pending loopback MCP tool call was not settled by the host result');
  }
  console.log(`[smoke] tool=bridge_ping input=${JSON.stringify(firstBoundary.invocation.input)} loopbackMcp=127.0.0.1 exposedBuiltInTools=0`);
  console.log(`[smoke] tool reply=${JSON.stringify(toolReply)} credits=${doneBoundary.credits ?? 'n/a'}`);
} finally {
  for (const session of trackedSessions) {
    await session.close().catch(() => undefined);
  }
}

const leftovers = [];
for (const session of trackedSessions) {
  if (isProcessAlive(session.pid)) leftovers.push(session.pid);
}
console.log(`[smoke] leftoverProcesses=${leftovers.length}`);
if (leftovers.length > 0) {
  throw new Error(`Leftover qodercli processes: ${leftovers.join(', ')}`);
}
console.log('[smoke] OK');
