import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LoopbackMcpServer,
  loopbackAuthHeaderMatches,
} from '../out/loopbackMcpServer.js';

async function startServer(callTool = async () => ({
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
}), tools = [{
  name: 'bridge_ping',
  description: 'Ping the VS Code bridge.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: true,
  },
}]) {
  const calls = [];
  const server = new LoopbackMcpServer({
    tools,
    serverName: 'test-bridge',
    serverVersion: '9.9.9',
    callTool: (name, args, context) => {
      calls.push({ name, args, context });
      return callTool(name, args, context);
    },
  });
  await server.start();
  return { server, calls };
}

async function post(server, body, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers ?? {}) };
  if (!('Authorization' in headers)) {
    if (options.token !== null) {
      headers.Authorization = `Bearer ${options.token ?? server.token}`;
    }
  }
  return fetch(options.url ?? server.url, {
    method: options.method ?? 'POST',
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

test('validates tool names and exposes a loopback-only MCP config with per-tool overrides', async () => {
  assert.throws(
    () => new LoopbackMcpServer({ tools: [{ name: '', description: '' }], callTool: async () => ({ content: [], isError: false }) }),
    /non-empty string/,
  );
  assert.throws(
    () => new LoopbackMcpServer({
      tools: [{ name: 'dup', description: '' }, { name: 'dup', description: '' }],
      callTool: async () => ({ content: [], isError: false }),
    }),
    /Duplicate MCP tool name/,
  );
  const { server } = await startServer(undefined, [
    { name: 'alpha', description: 'Alpha tool' },
    { name: 'beta', description: 'Beta tool', inputSchema: { type: 'object' } },
  ]);
  try {
    assert.match(server.token, /^[0-9a-f]{48}$/);
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const config = server.mcpServerConfig();
    assert.deepEqual(config, {
      mcpServers: {
        'test-bridge': {
          type: 'http',
          url: server.url,
          headers: { Authorization: `Bearer ${server.token}` },
          trust: true,
          alwaysAllow: ['alpha', 'beta'],
          toolOverrides: {
            alpha: { alwaysLoad: true, exposedName: 'alpha' },
            beta: { alwaysLoad: true, exposedName: 'beta' },
          },
        },
      },
    });
    assert.deepEqual(server.mcpServerConfig('custom'), {
      mcpServers: {
        custom: config.mcpServers['test-bridge'],
      },
    });
  } finally {
    await server.close();
  }
});

test('requires constant-time bearer authentication and rejects unsupported methods', async () => {
  const { server } = await startServer();
  try {
    assert.equal(loopbackAuthHeaderMatches(server.token, `Bearer ${server.token}`), true);
    assert.equal(loopbackAuthHeaderMatches(server.token, `Bearer wrong`), false);
    assert.equal(loopbackAuthHeaderMatches(server.token, undefined), false);

    const noAuth = await post(server, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: null });
    assert.equal(noAuth.status, 401);
    const wrongAuth = await post(server, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'wrong' });
    assert.equal(wrongAuth.status, 401);

    const get = await post(server, undefined, { method: 'GET' });
    assert.equal(get.status, 405);
    const del = await post(server, undefined, { method: 'DELETE' });
    assert.equal(del.status, 405);
    const put = await post(server, { jsonrpc: '2.0', id: 1, method: 'ping' }, { method: 'PUT' });
    assert.equal(put.status, 405);

    const wrongPath = await post(server, { jsonrpc: '2.0', id: 1, method: 'ping' }, {
      url: `http://127.0.0.1:${server.port}/other`,
    });
    assert.equal(wrongPath.status, 404);
  } finally {
    await server.close();
  }
});

test('handles JSON-RPC parse errors, batches, notifications, initialize, ping, and tools/list', async () => {
  const { server } = await startServer();
  try {
    const badJson = await post(server, '{not remote protocol json');
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, -32700);

    const invalid = await post(server, '[]');
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, -32600);

    const batch = await post(server, [
      { jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 'ignored', method: 'ping' },
    ]);
    assert.equal(batch.status, 200);
    const initBody = await batch.json();
    assert.deepEqual(initBody, {
      jsonrpc: '2.0',
      id: 'init-1',
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'test-bridge', version: '9.9.9' },
      },
    });

    const defaultInit = await (await post(server, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })).json();
    assert.equal(defaultInit.result.protocolVersion, '2025-03-26');

    const ping = await (await post(server, { jsonrpc: '2.0', id: 3, method: 'ping' })).json();
    assert.deepEqual(ping, { jsonrpc: '2.0', id: 3, result: {} });

    const listed = await (await post(server, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).json();
    assert.deepEqual(listed.result.tools, [{
      name: 'bridge_ping',
      description: 'Ping the VS Code bridge.',
      inputSchema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
        additionalProperties: true,
      },
    }]);

    const discover = await (await post(server, { jsonrpc: '2.0', id: 5, method: 'server/discover' })).json();
    assert.equal(discover.error.code, -32601);
    const unknown = await (await post(server, { jsonrpc: '2.0', id: 6, method: 'resources/list' })).json();
    assert.equal(unknown.error.code, -32601);

    const notification = await post(server, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notification.status, 202);
    assert.deepEqual(await notification.json(), {});
  } finally {
    await server.close();
  }
});

test('executes tools/call with raw schema results, images, unknown tools, and errors', async () => {
  const { server, calls } = await startServer(async (name) => {
    if (name === 'image_tool') {
      return {
        content: [
          { type: 'text', text: 'caption' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ],
        isError: false,
      };
    }
    if (name === 'throw_tool') throw new Error('handler exploded');
    return { content: [{ type: 'text', text: 'pong' }], isError: false };
  }, [
    { name: 'bridge_ping', description: 'ping' },
    { name: 'image_tool', description: 'image' },
    { name: 'throw_tool', description: 'throw' },
  ]);
  try {
    const response = await post(server, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'bridge_ping', arguments: { message: 'hello', extra: 1 } },
    });
    const body = await response.json();
    assert.deepEqual(body, {
      jsonrpc: '2.0',
      id: 10,
      result: { content: [{ type: 'text', text: 'pong' }], isError: false },
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, { message: 'hello', extra: 1 });
    assert.equal(calls[0].context.requestId, 10);
    assert.equal(calls[0].context.signal.aborted, false);

    const imageBody = await (await post(server, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'image_tool', arguments: {} },
    })).json();
    assert.deepEqual(imageBody.result.content, [
      { type: 'text', text: 'caption' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ]);

    const thrown = await (await post(server, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'throw_tool', arguments: {} },
    })).json();
    assert.equal(thrown.result.isError, true);
    assert.match(thrown.result.content[0].text, /handler exploded/);

    const unknown = await (await post(server, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'missing_tool', arguments: {} },
    })).json();
    assert.equal(unknown.result.isError, true);
    assert.match(unknown.result.content[0].text, /Unknown tool: missing_tool/);
  } finally {
    await server.close();
  }
});

test('suspends tools/call until host results, cancellation, or shutdown', async () => {
  const pendingResolvers = [];
  const { server, calls } = await startServer((_name, _args, context) => new Promise((resolve) => {
    pendingResolvers.push(resolve);
    context.signal.addEventListener('abort', () => {
      assert.equal(context.signal.aborted, true);
    });
  }));
  try {
    const callResponse = post(server, {
      jsonrpc: '2.0',
      id: 'pending-1',
      method: 'tools/call',
      params: { name: 'bridge_ping', arguments: { message: 'wait' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.pendingCount, 1);
    assert.equal(calls.length, 1);
    pendingResolvers.shift()({ content: [{ type: 'text', text: 'late-pong' }], isError: false });
    const result = await (await callResponse).json();
    assert.deepEqual(result.result, {
      content: [{ type: 'text', text: 'late-pong' }],
      isError: false,
    });
    assert.equal(server.pendingCount, 0);

    const cancelledResponse = post(server, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'bridge_ping', arguments: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.pendingCount, 1);
    const cancelAck = await post(server, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 21 },
    });
    assert.equal(cancelAck.status, 202);
    const cancelled = await (await cancelledResponse).json();
    assert.equal(cancelled.result.isError, true);
    assert.match(cancelled.result.content[0].text, /cancelled/i);
    assert.equal(calls.at(-1).context.signal.aborted, true);
    assert.equal(server.pendingCount, 0);

    const abortResponse = post(server, {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'bridge_ping', arguments: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.pendingCount, 1);
    server.abortPending('session ended');
    const aborted = await (await abortResponse).json();
    assert.equal(aborted.result.isError, true);
    assert.match(aborted.result.content[0].text, /session ended/);
    assert.equal(server.pendingCount, 0);
  } finally {
    await server.close();
  }
  await server.close();
  assert.throws(() => server.url, /not started/);
});
