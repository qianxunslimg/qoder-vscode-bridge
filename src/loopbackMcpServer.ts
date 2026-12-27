import * as crypto from 'node:crypto';
import * as http from 'node:http';

export interface LoopbackMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: object;
}

export type LoopbackMcpContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string };

export interface LoopbackMcpToolResult {
  readonly content: readonly LoopbackMcpContent[];
  readonly isError: boolean;
}

export interface LoopbackMcpCallContext {
  readonly requestId: string | number | null;
  readonly signal: AbortSignal;
}

export type LoopbackMcpToolHandler = (
  name: string,
  args: Record<string, unknown>,
  context: LoopbackMcpCallContext,
) => Promise<LoopbackMcpToolResult>;

export interface LoopbackMcpServerOptions {
  readonly tools: readonly LoopbackMcpTool[];
  readonly callTool: LoopbackMcpToolHandler;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly host?: string;
}

interface PendingCall {
  readonly key: string;
  readonly id: string | number | null;
  readonly controller: AbortController;
  readonly respond: (result: LoopbackMcpToolResult) => void;
  settled: boolean;
}

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_SERVER_NAME = 'qoder-vscode-bridge';
const DEFAULT_SERVER_VERSION = '1.0.0';

function jsonRpcIdKey(id: unknown): string {
  if (typeof id === 'number' || typeof id === 'string') return `${typeof id}:${id}`;
  return 'null';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function normalizeResult(result: LoopbackMcpToolResult): LoopbackMcpToolResult {
  const content = Array.isArray(result.content)
    ? result.content
        .filter((item): item is LoopbackMcpContent => Boolean(item) && typeof item === 'object')
        .map((item) => {
          if (item.type === 'image') {
            return {
              type: 'image' as const,
              mimeType: typeof item.mimeType === 'string' ? item.mimeType : 'application/octet-stream',
              data: typeof item.data === 'string' ? item.data : '',
            };
          }
          return {
            type: 'text' as const,
            text: typeof (item as { text?: unknown }).text === 'string'
              ? (item as { text: string }).text
              : String((item as { text?: unknown }).text ?? ''),
          };
        })
    : [];
  return { content, isError: result.isError === true };
}

function bearerHeaderMatches(expected: Buffer, provided: string | undefined): boolean {
  if (typeof provided !== 'string') return false;
  const actual = Buffer.from(provided, 'utf8');
  if (actual.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export class LoopbackMcpServer {
  public readonly token: string;
  private readonly tools: readonly LoopbackMcpTool[];
  private readonly callTool: LoopbackMcpToolHandler;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly host: string;
  private readonly authHeader: Buffer;
  private readonly server: http.Server;
  private readonly pending = new Map<string, PendingCall>();
  private started = false;
  private closed = false;
  private actualPort = 0;

  constructor(options: LoopbackMcpServerOptions) {
    const names = new Set<string>();
    for (const tool of options.tools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) {
        throw new Error('MCP tool name must be a non-empty string.');
      }
      if (names.has(tool.name)) {
        throw new Error(`Duplicate MCP tool name: ${tool.name}`);
      }
      names.add(tool.name);
    }
    this.token = crypto.randomBytes(24).toString('hex');
    this.authHeader = Buffer.from(`Bearer ${this.token}`, 'utf8');
    this.tools = options.tools.map((tool) => ({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: tool.inputSchema,
    }));
    this.callTool = options.callTool;
    this.serverName = options.serverName?.trim() || DEFAULT_SERVER_NAME;
    this.serverVersion = options.serverVersion?.trim() || DEFAULT_SERVER_VERSION;
    this.host = options.host ?? '127.0.0.1';
    this.server = http.createServer((request, response) => {
      void this.handleRequest(request, response);
    });
  }

  public get port(): number {
    return this.actualPort;
  }

  public get url(): string {
    if (!this.started || !this.actualPort) {
      throw new Error('Loopback MCP server is not started.');
    }
    return `http://${this.host}:${this.actualPort}/mcp`;
  }

  public get pendingCount(): number {
    return this.pending.size;
  }

  public async start(): Promise<void> {
    if (this.started) return;
    if (this.closed) throw new Error('Loopback MCP server is closed.');
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off('error', onError);
        const address = this.server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Loopback MCP server failed to bind a TCP port.'));
          return;
        }
        this.actualPort = address.port;
        this.started = true;
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(0, this.host);
    });
  }

  public mcpServerConfig(serverName?: string): Record<string, unknown> {
    const name = serverName?.trim() || this.serverName;
    const exposedNames = this.tools.map((tool) => tool.name);
    const toolOverrides: Record<string, { alwaysLoad: boolean; exposedName: string }> = {};
    for (const toolName of exposedNames) {
      toolOverrides[toolName] = { alwaysLoad: true, exposedName: toolName };
    }
    return {
      mcpServers: {
        [name]: {
          type: 'http',
          url: this.url,
          headers: { Authorization: `Bearer ${this.token}` },
          trust: true,
          alwaysAllow: exposedNames,
          toolOverrides,
        },
      },
    };
  }

  public abortPending(reason = 'Tool call cancelled.'): void {
    for (const pending of [...this.pending.values()]) {
      pending.controller.abort();
      pending.respond({
        content: [{ type: 'text', text: reason }],
        isError: true,
      });
    }
  }

  public async close(): Promise<void> {
    if (this.closed && !this.started) return;
    this.closed = true;
    this.abortPending('MCP server closed.');
    this.pending.clear();
    if (!this.started) return;
    await new Promise<void>((resolve) => {
      const finish = () => resolve();
      try {
        this.server.close(() => finish());
      } catch {
        finish();
        return;
      }
      try {
        this.server.closeAllConnections?.();
      } catch {
        // ignore sockets that cannot be force-closed
      }
      const timer = setTimeout(finish, 1000);
      timer.unref?.();
    });
    this.started = false;
    this.actualPort = 0;
  }

  private async handleRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      if (!bearerHeaderMatches(this.authHeader, request.headers.authorization)) {
        this.sendJson(response, 401, { error: 'unauthorized' });
        return;
      }
      if (request.method === 'GET' || request.method === 'DELETE') {
        this.sendJson(response, 405, { error: 'method not allowed' });
        return;
      }
      if (request.method !== 'POST') {
        this.sendJson(response, 405, { error: 'method not allowed' });
        return;
      }
      const pathname = new URL(request.url ?? '/', `http://${this.host}`).pathname;
      if (pathname !== '/mcp') {
        this.sendJson(response, 404, { error: 'not found' });
        return;
      }
      const body = await this.readBody(request);
      if (body === undefined) {
        this.sendJson(response, 413, { error: 'payload too large' });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        this.sendJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      const message = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!message || typeof message !== 'object') {
        this.sendJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      await this.handleJsonRpc(message as Record<string, unknown>, request, response);
    } catch (error) {
      if (!response.headersSent) {
        this.sendJson(response, 500, { error: errorMessage(error) });
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  }

  private async handleJsonRpc(
    message: Record<string, unknown>,
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const method = typeof message.method === 'string' ? message.method : '';
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const rawId = message.id;
    const id: string | number | null = typeof rawId === 'string' || typeof rawId === 'number'
      ? rawId
      : null;
    const params = message.params && typeof message.params === 'object'
      ? message.params as Record<string, unknown>
      : {};

    if (!hasId || method.startsWith('notifications/')) {
      if (method === 'notifications/cancelled') {
        this.cancelPending(params.requestId);
      }
      response.writeHead(202, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({}));
      return;
    }

    if (method === 'initialize') {
      const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      this.sendJson(response, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: this.serverName, version: this.serverVersion },
        },
      });
      return;
    }

    if (method === 'ping') {
      this.sendJson(response, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      this.sendJson(response, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
          })),
        },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const rawArgs = params.arguments && typeof params.arguments === 'object'
        ? params.arguments as Record<string, unknown>
        : {};
      this.handleToolsCall(id, toolName, rawArgs, response);
      return;
    }

    this.sendJson(response, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method || '(empty)'}` },
    });
    void request;
  }

  private handleToolsCall(
    id: string | number | null,
    toolName: string,
    args: Record<string, unknown>,
    response: http.ServerResponse,
  ): void {
    const tool = this.tools.find((item) => item.name === toolName);
    if (!tool) {
      this.sendToolResult(response, id, {
        content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
        isError: true,
      });
      return;
    }
    const key = `${jsonRpcIdKey(id)}:${crypto.randomBytes(6).toString('hex')}`;
    const controller = new AbortController();
    let settled = false;
    const pending: PendingCall = {
      key,
      id,
      controller,
      settled: false,
      respond: (rawResult) => {
        if (settled || pending.settled) return;
        settled = true;
        pending.settled = true;
        this.pending.delete(key);
        this.sendToolResult(response, id, normalizeResult(rawResult));
      },
    };
    this.pending.set(key, pending);
    Promise.resolve()
      .then(() => this.callTool(toolName, args, {
        requestId: id,
        signal: controller.signal,
      }))
      .then((result) => pending.respond(result))
      .catch((error) => {
        if (pending.settled) return;
        if (controller.signal.aborted) {
          pending.respond({
            content: [{ type: 'text', text: 'Tool call cancelled.' }],
            isError: true,
          });
          return;
        }
        pending.respond({
          content: [{ type: 'text', text: errorMessage(error) }],
          isError: true,
        });
      });
  }

  private cancelPending(rawRequestId: unknown): void {
    const keyPrefix = `${jsonRpcIdKey(rawRequestId)}:`;
    for (const pending of [...this.pending.values()]) {
      if (!pending.key.startsWith(keyPrefix)) continue;
      pending.controller.abort();
      pending.respond({
        content: [{ type: 'text', text: 'Tool call cancelled.' }],
        isError: true,
      });
    }
  }

  private sendToolResult(
    response: http.ServerResponse,
    id: string | number | null,
    result: LoopbackMcpToolResult,
  ): void {
    if (response.writableEnded) return;
    this.sendJson(response, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: result.content,
        isError: result.isError,
      },
    });
  }

  private sendJson(response: http.ServerResponse, status: number, payload: unknown): void {
    if (response.writableEnded || response.destroyed) return;
    const body = JSON.stringify(payload);
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    response.end(body);
  }

  private async readBody(request: http.IncomingMessage): Promise<string | undefined> {
    return new Promise<string | undefined>((resolve, reject) => {
      let size = 0;
      let tooLarge = false;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        if (tooLarge) resolve(undefined);
        else resolve(Buffer.concat(chunks).toString('utf8'));
      });
      request.on('error', (error) => reject(error));
    });
  }
}

export function loopbackAuthHeaderMatches(expectedToken: string, authorization: string | undefined): boolean {
  return bearerHeaderMatches(Buffer.from(`Bearer ${expectedToken}`, 'utf8'), authorization);
}
