import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { BridgeDiagnostics, errorMetadata, textLength } from './diagnostics.js';
import {
  LoopbackMcpServer,
  type LoopbackMcpContent,
  type LoopbackMcpToolResult,
} from './loopbackMcpServer.js';
import type { NativeToolDescriptor } from './nativeToolPolicy.js';
import {
  DEFAULT_CLI_CAPABILITIES,
  type CliCapabilities,
} from './qoderCli.js';
import { DEFAULT_SDK_IDLE_TIMEOUT_MS } from './sdkIdleTimeout.js';

export const QODER_NATIVE_CALL_ID_PREFIX = 'qoder-native-';
export const DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS = 300_000;
export const DEFAULT_CLI_IDLE_TIMEOUT_MS = DEFAULT_SDK_IDLE_TIMEOUT_MS;
export const DEFAULT_MCP_SERVER_NAME = 'qoder-vscode-bridge';
const DEFAULT_KILL_GRACE_MS = 6000;

export interface CliTextContentBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface CliImageContentBlock {
  readonly type: 'image';
  readonly source: {
    readonly type: 'base64';
    readonly media_type: string;
    readonly data: string;
  };
}

export type CliPromptContentBlock = CliTextContentBlock | CliImageContentBlock;
export type CliPromptContent = string | readonly CliPromptContentBlock[];

export interface NativeToolContentText {
  readonly type: 'text';
  readonly text: string;
}

export interface NativeToolContentImage {
  readonly type: 'image';
  readonly mimeType: string;
  readonly data: string;
}

export type NativeToolContent = NativeToolContentText | NativeToolContentImage;

export interface NativeToolResult {
  readonly callId: string;
  readonly text: string;
  readonly isError: boolean;
  readonly content?: readonly NativeToolContent[];
}

export interface NativeToolInvocation {
  readonly callId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export type CliSessionBoundary =
  | { readonly kind: 'tool_call'; readonly invocation: NativeToolInvocation }
  | { readonly kind: 'done'; readonly text: string; readonly credits?: number };

export interface CliResultTelemetry {
  readonly subtype: string;
  readonly result?: string;
  readonly totalCredits?: number;
  readonly modelUsage?: unknown;
  readonly usage?: unknown;
  readonly permissionDenials?: readonly unknown[];
  readonly numTurns?: number;
  readonly durationMs?: number;
}

export interface CliStreamSink {
  onTextDelta(text: string): void;
  onThinkingDelta?(text: string, id?: string): void;
}

export interface CliModelOptions {
  readonly thinking?: string;
  readonly thinkingBudget?: number;
  readonly reasoningEffort?: string;
  readonly contextWindow?: number;
}

export interface CliSessionOptions {
  readonly cliPath: string;
  readonly model: string;
  readonly prompt: CliPromptContent;
  readonly nativeTools?: readonly NativeToolDescriptor[];
  readonly modelOptions?: CliModelOptions;
  readonly includePartialMessages?: boolean;
  readonly authToken?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nativeToolResultTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly onToolTimeout?: (toolName: string, timeoutMs: number) => void;
  readonly onResult?: (telemetry: CliResultTelemetry) => void;
  readonly onTerminated?: (session: CliSession) => void;
  readonly diagnostics?: BridgeDiagnostics;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly workDirRoot?: string;
  readonly capabilities?: CliCapabilities;
}

export interface BuildCliArgsOptions {
  readonly model: string;
  readonly modelOptions?: CliModelOptions;
  readonly includePartialMessages?: boolean;
  readonly mcpConfig?: Record<string, unknown>;
  readonly serverName?: string;
  readonly capabilities?: CliCapabilities;
}

function usePartialMessages(requested: boolean | undefined, capabilities: CliCapabilities): boolean {
  return requested !== false && capabilities.includePartialMessages;
}

export function buildCliArgs(options: BuildCliArgsOptions): string[] {
  const capabilities = options.capabilities ?? DEFAULT_CLI_CAPABILITIES;
  const modelOptions = options.modelOptions ?? {};
  const effort = typeof modelOptions.reasoningEffort === 'string'
    ? modelOptions.reasoningEffort.trim()
    : '';
  const args: string[] = ['-p', '-m', options.model];

  if (capabilities.thinking) {
    let thinking = typeof modelOptions.thinking === 'string' && modelOptions.thinking.trim()
      ? modelOptions.thinking.trim()
      : (effort === 'off' ? 'disabled' : 'adaptive');
    const budget = typeof modelOptions.thinkingBudget === 'number'
      && Number.isFinite(modelOptions.thinkingBudget)
      && modelOptions.thinkingBudget > 0
      ? Math.floor(modelOptions.thinkingBudget)
      : undefined;
    if (thinking === 'enabled' && budget === undefined) {
      thinking = 'adaptive';
    }
    args.push('--thinking', thinking);
    if (thinking === 'enabled' && budget !== undefined && capabilities.thinkingBudget) {
      args.push('--thinking-budget', String(budget));
    }
  }

  if (capabilities.reasoningEffort && effort && effort !== 'auto') {
    args.push('--reasoning-effort', effort);
  }

  if (
    capabilities.contextWindow
    && typeof modelOptions.contextWindow === 'number'
    && Number.isFinite(modelOptions.contextWindow)
    && modelOptions.contextWindow > 0
  ) {
    args.push('--context-window', String(Math.floor(modelOptions.contextWindow)));
  }

  if (capabilities.noSessionPersistence) {
    args.push('--no-session-persistence');
  }
  if (capabilities.inputFormat) {
    args.push('--input-format', 'stream-json');
  }
  if (capabilities.outputFormat) {
    args.push('--output-format', 'stream-json');
  }
  if (usePartialMessages(options.includePartialMessages, capabilities)) {
    args.push('--include-partial-messages');
  }
  if (capabilities.tools) {
    args.push('--tools', '');
  }
  if (capabilities.strictMcpConfig) {
    args.push('--strict-mcp-config');
  }
  if (options.mcpConfig && options.serverName && capabilities.mcpConfig) {
    args.push('--mcp-config', JSON.stringify(options.mcpConfig));
    if (capabilities.allowedMcpServerNames) {
      args.push('--allowed-mcp-server-names', options.serverName);
    }
  }
  if (capabilities.settingSources) {
    args.push('--setting-sources', 'local');
  }
  if (capabilities.settings) {
    args.push('--settings', JSON.stringify({ mcp: { lazyLoad: false } }));
  }
  if (capabilities.disallowedTools) {
    args.push('--disallowed-tools', 'ImageUnderstand');
  }
  return args;
}

interface PendingSessionCall {
  readonly callId: string;
  readonly toolName: string;
  readonly settle: (result: LoopbackMcpToolResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface BoundaryWaiter {
  readonly resolve: (boundary: CliSessionBoundary) => void;
  readonly reject: (error: Error) => void;
}

function nativeResultToMcpContent(result: NativeToolResult): LoopbackMcpContent[] {
  if (Array.isArray(result.content) && result.content.length > 0) {
    return result.content.map((item) => {
      if (item.type === 'image') {
        return { type: 'image' as const, mimeType: item.mimeType, data: item.data };
      }
      return { type: 'text' as const, text: item.text };
    });
  }
  const fallback = typeof result.text === 'string' && result.text.length > 0
    ? result.text
    : (result.isError ? 'Tool execution failed.' : '');
  return [{ type: 'text', text: fallback }];
}

function abortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export class CliSession {
  public readonly sessionId = randomUUID();
  private readonly options: CliSessionOptions;
  private readonly serverName: string;
  private readonly nativeToolResultTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly capabilities: CliCapabilities;
  private readonly diagnostics?: BridgeDiagnostics;
  private mcp?: LoopbackMcpServer;
  private child?: ChildProcess;
  private childPid?: number;
  private workDir?: string;
  private started = false;
  private closed = false;
  private cancelled = false;
  private exited = false;
  private exitInfo?: { code: number | null; signal: NodeJS.Signals | null };
  private exitPromise?: Promise<void>;
  private resolveExit?: () => void;
  private closePromise?: Promise<void>;
  private boundaryQueue: CliSessionBoundary[] = [];
  private boundaryWaiter?: BoundaryWaiter;
  private pendingCalls = new Map<string, PendingSessionCall>();
  private currentSink?: CliStreamSink;
  private readonly thinkingIds = new Map<number, string>();
  private readonly streamedThinking = new Set<number>();
  private thinkingSequence = 0;
  private thinkingDeltaCount = 0;
  private thinkingDeltaLength = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private killTimer?: ReturnType<typeof setTimeout>;
  private awaitingHostTool = false;
  private terminationError?: Error;
  private lastTelemetry?: CliResultTelemetry;
  private finalBoundaryEmitted = false;
  private stdoutBuffer = '';
  private stderrTail: string[] = [];
  private initTools: string[] = [];
  private initModelId?: string;
  private terminatedNotified = false;

  constructor(options: CliSessionOptions) {
    this.options = options;
    this.serverName = options.serverName?.trim() || DEFAULT_MCP_SERVER_NAME;
    this.nativeToolResultTimeoutMs = Math.max(
      100,
      Math.floor(options.nativeToolResultTimeoutMs ?? DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS),
    );
    this.idleTimeoutMs = Math.max(
      100,
      Math.floor(options.idleTimeoutMs ?? DEFAULT_CLI_IDLE_TIMEOUT_MS),
    );
    this.killGraceMs = Math.max(100, Math.floor(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS));
    this.capabilities = options.capabilities ?? DEFAULT_CLI_CAPABILITIES;
    this.diagnostics = options.diagnostics;
  }

  public get pid(): number | undefined {
    return this.childPid;
  }

  public get thinkingStats(): { deltaCount: number; deltaLength: number } {
    return { deltaCount: this.thinkingDeltaCount, deltaLength: this.thinkingDeltaLength };
  }

  public get lastResult(): CliResultTelemetry | undefined {
    return this.lastTelemetry;
  }

  public get initRegisteredTools(): readonly string[] {
    return [...this.initTools];
  }

  public get initModel(): string | undefined {
    return this.initModelId;
  }

  public isUsable(): boolean {
    return !this.closed && !this.cancelled && this.terminationError === undefined;
  }

  public hasPendingCall(callId: string): boolean {
    return this.pendingCalls.has(callId);
  }

  public async start(sink: CliStreamSink): Promise<CliSessionBoundary> {
    if (this.started) throw new Error('CliSession has already been started.');
    if (this.closed) throw new Error('Qoder CLI session is closed.');
    if (this.cancelled) throw abortError('Qoder CLI request cancelled.');
    this.started = true;
    this.currentSink = sink;
    try {
      this.workDir = mkdtempSync(path.join(this.options.workDirRoot ?? tmpdir(), 'qoder-bridge-'));
      const tools = this.options.nativeTools ?? [];
      if (tools.length > 0) {
        this.mcp = new LoopbackMcpServer({
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
          callTool: (name, args, context) => this.handleMcpToolCall(name, args, context),
          serverName: this.serverName,
          serverVersion: this.options.serverVersion ?? '1.2.0',
        });
        await this.mcp.start();
      }
      const mcpConfig = this.mcp?.mcpServerConfig(this.serverName);
      const args = buildCliArgs({
        model: this.options.model,
        modelOptions: this.options.modelOptions,
        includePartialMessages: this.options.includePartialMessages,
        mcpConfig,
        serverName: this.serverName,
        capabilities: this.capabilities,
      });
      const env: NodeJS.ProcessEnv = { ...(this.options.env ?? process.env) };
      const token = this.options.authToken?.trim();
      if (token) env.QODER_PERSONAL_ACCESS_TOKEN = token;
      this.diagnostics?.event('cli_spawn', {
        sessionId: this.sessionId,
        model: this.options.model,
        status: 'spawned',
        toolCount: tools.length,
        timeoutMs: this.idleTimeoutMs,
      });
      this.spawnChild(args, env);
      this.writeUserMessage();
      return await this.waitForBoundary();
    } catch (error) {
      void this.close().catch(() => undefined);
      throw error;
    }
  }

  public async continueWithToolResult(
    result: NativeToolResult,
    sink: CliStreamSink,
  ): Promise<CliSessionBoundary> {
    if (this.terminationError) throw this.terminationError;
    if (this.cancelled) throw abortError('Qoder CLI request cancelled.');
    if (this.closed) throw new Error('Qoder CLI session is closed.');
    const pending = this.pendingCalls.get(result.callId);
    if (!pending) {
      throw new Error(`No pending Qoder CLI tool call for ${result.callId}.`);
    }
    this.currentSink = sink;
    this.thinkingIds.clear();
    this.streamedThinking.clear();
    this.thinkingDeltaCount = 0;
    this.thinkingDeltaLength = 0;
    this.awaitingHostTool = false;
    pending.settle({
      content: nativeResultToMcpContent(result),
      isError: result.isError === true,
    });
    this.diagnostics?.event('tool_result_received', {
      sessionId: this.sessionId,
      callId: result.callId,
      tool: pending.toolName,
      status: result.isError ? 'error' : 'ok',
      textLength: textLength(result.text),
    });
    this.touchProgress();
    return this.waitForBoundary();
  }

  public async cancel(reason = 'Qoder CLI request cancelled.'): Promise<void> {
    if (!this.cancelled) {
      this.cancelled = true;
      this.diagnostics?.event('session_cancelled', {
        sessionId: this.sessionId,
        status: 'cancelled',
      });
    }
    this.disarmIdleTimer();
    this.boundaryQueue.length = 0;
    if (!this.finalBoundaryEmitted && this.terminationError === undefined) {
      this.failSession(abortError(reason));
    } else {
      this.settlePendingWithText(reason);
      this.mcp?.abortPending(reason);
      this.notifyTerminated();
    }
    this.signalStop();
  }

  public close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.performClose();
    }
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.disarmIdleTimer();
      this.boundaryQueue.length = 0;
      if (!this.finalBoundaryEmitted && !this.cancelled && this.terminationError === undefined) {
        this.failSession(new Error('Qoder CLI session closed.'));
      } else {
        this.settlePendingWithText('Qoder CLI session closed.');
        this.mcp?.abortPending('Qoder CLI session closed.');
        this.notifyTerminated();
      }
    }
    if (this.child && !this.exited) {
      if (!this.finalBoundaryEmitted) {
        this.signalStop();
        const exited = await this.waitForExit(this.killGraceMs);
        if (!exited && !this.exited) {
          this.sendSignal('SIGKILL');
          await this.waitForExit(1500);
        }
      } else {
        let exited = await this.waitForExit(1000);
        if (!exited) {
          this.signalStop();
          exited = await this.waitForExit(this.killGraceMs);
          if (!exited) {
            this.sendSignal('SIGKILL');
            await this.waitForExit(1500);
          }
        }
      }
    }
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    await this.mcp?.close().catch(() => undefined);
    this.mcp = undefined;
    this.cleanupWorkDir();
  }

  private spawnChild(args: string[], env: NodeJS.ProcessEnv): void {
    let child: ChildProcess;
    try {
      child = spawn(this.options.cliPath, args, {
        cwd: this.workDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to start qodercli: ${message}`);
    }
    this.child = child;
    this.childPid = child.pid;
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    child.stdin?.on('error', () => { /* child may exit before reading stdin */ });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.handleStdoutChunk(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => this.handleStderrChunk(chunk));
    child.once('error', (error: NodeJS.ErrnoException) => {
      const message = error.code === 'ENOENT'
        ? `qodercli executable was not found at ${this.options.cliPath}. Install Qoder CLI or update qoderBridge.cliPath.`
        : `qodercli failed to start: ${error.message}`;
      this.failSession(new Error(message));
      this.markExited(null, null);
    });
    child.once('close', (code, signal) => {
      this.flushStdout();
      this.markExited(code, signal);
    });
  }

  private writeUserMessage(): void {
    const stdin = this.child?.stdin;
    if (!stdin) return;
    const line = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: this.options.prompt,
      },
      parent_tool_use_id: null,
    });
    try {
      stdin.write(`${line}\n`);
      stdin.end();
    } catch {
      // The child may have exited already; the close handler reports the failure.
    }
  }

  private markExited(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitInfo = { code, signal };
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    this.disarmIdleTimer();
    const resolve = this.resolveExit;
    this.resolveExit = undefined;
    resolve?.();
    this.diagnostics?.event('cli_exit', {
      sessionId: this.sessionId,
      status: this.cancelled
        ? 'cancelled'
        : (this.finalBoundaryEmitted ? 'completed' : 'error'),
      errorCode: typeof code === 'number' ? code : undefined,
    });
    if (!this.finalBoundaryEmitted && !this.cancelled && !this.closed) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 'null'}`;
      const detail = this.stderrTail.at(-1)?.trim();
      const error = new Error(
        `Qoder CLI exited before returning a result (${reason})${detail ? `: ${detail.slice(0, 300)}` : '.'}`,
      );
      this.failSession(error);
    } else {
      this.notifyTerminated();
    }
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    if (!this.exitPromise) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      timer.unref?.();
      void this.exitPromise!.then(() => finish(true));
    });
  }

  private waitForBoundary(): Promise<CliSessionBoundary> {
    if (this.terminationError) return Promise.reject(this.terminationError);
    if (this.cancelled) return Promise.reject(abortError('Qoder CLI request cancelled.'));
    if (this.closed) return Promise.reject(new Error('Qoder CLI session is closed.'));
    const queued = this.boundaryQueue.shift();
    if (queued) {
      if (queued.kind === 'done') this.disarmIdleTimer();
      return Promise.resolve(queued);
    }
    return new Promise<CliSessionBoundary>((resolve, reject) => {
      this.boundaryWaiter = { resolve, reject };
      if (!this.awaitingHostTool) this.armIdleTimer();
    });
  }

  private deliverBoundary(boundary: CliSessionBoundary): void {
    if (this.cancelled || this.terminationError) return;
    if (boundary.kind === 'done') {
      this.finalBoundaryEmitted = true;
      this.disarmIdleTimer();
    }
    const waiter = this.boundaryWaiter;
    this.boundaryWaiter = undefined;
    if (waiter) waiter.resolve(boundary);
    else this.boundaryQueue.push(boundary);
  }

  private handleMcpToolCall(
    name: string,
    args: Record<string, unknown>,
    context: { readonly requestId: string | number | null; readonly signal: AbortSignal },
  ): Promise<LoopbackMcpToolResult> {
    if (this.closed || this.cancelled || this.terminationError) {
      return Promise.resolve({
        content: [{ type: 'text', text: 'Qoder CLI session is not available.' }],
        isError: true,
      });
    }
    const callId = `${QODER_NATIVE_CALL_ID_PREFIX}${randomUUID()}`;
    return new Promise<LoopbackMcpToolResult>((resolve) => {
      let settled = false;
      const settle = (result: LoopbackMcpToolResult): void => {
        if (settled) return;
        settled = true;
        const pending = this.pendingCalls.get(callId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(callId);
        }
        resolve(result);
      };
      const timer = setTimeout(() => {
        const pending = this.pendingCalls.get(callId);
        if (!pending) return;
        const seconds = Math.ceil(this.nativeToolResultTimeoutMs / 1000);
        const error = new Error(
          `Qoder did not receive the VS Code tool result for "${name}" within ${seconds} seconds. `
          + 'The tool call timed out.',
        );
        this.diagnostics?.event('tool_result_timeout', {
          sessionId: this.sessionId,
          callId,
          tool: name,
          status: 'timeout',
          timeoutMs: this.nativeToolResultTimeoutMs,
        });
        try {
          this.options.onToolTimeout?.(name, this.nativeToolResultTimeoutMs);
        } catch {
          // Preserve the timeout flow.
        }
        settle({ content: [{ type: 'text', text: error.message }], isError: true });
        void this.cancel(error.message).catch(() => undefined);
        void this.close().catch(() => undefined);
      }, this.nativeToolResultTimeoutMs);
      timer.unref?.();
      this.pendingCalls.set(callId, { callId, toolName: name, settle, timer });
      context.signal.addEventListener('abort', () => {
        settle({ content: [{ type: 'text', text: 'Tool call cancelled.' }], isError: true });
      }, { once: true });
      this.awaitingHostTool = true;
      this.disarmIdleTimer();
      this.diagnostics?.event('tool_call', {
        sessionId: this.sessionId,
        callId,
        tool: name,
        status: 'emitted',
      });
      this.deliverBoundary({
        kind: 'tool_call',
        invocation: { callId, name, input: args ?? {} },
      });
    });
  }

  private settlePendingWithText(text: string): void {
    for (const pending of [...this.pendingCalls.values()]) {
      pending.settle({ content: [{ type: 'text', text }], isError: true });
    }
  }

  private failSession(error: Error): void {
    if (this.terminationError === undefined) this.terminationError = error;
    this.disarmIdleTimer();
    const waiter = this.boundaryWaiter;
    this.boundaryWaiter = undefined;
    waiter?.reject(this.terminationError);
    this.settlePendingWithText(this.terminationError.message);
    this.mcp?.abortPending(this.terminationError.message);
    this.notifyTerminated();
  }

  private notifyTerminated(): void {
    if (this.terminatedNotified) return;
    this.terminatedNotified = true;
    try {
      this.options.onTerminated?.(this);
    } catch {
      // Lifecycle notifications must not break cleanup.
    }
  }

  private armIdleTimer(): void {
    this.disarmIdleTimer();
    if (this.closed || this.cancelled || this.awaitingHostTool || this.terminationError) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.closed || this.cancelled || this.awaitingHostTool || this.terminationError) return;
      const seconds = Math.ceil(this.idleTimeoutMs / 1000);
      const error = new Error(
        `Qoder CLI did not produce meaningful progress within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}. `
        + 'The upstream model or connection may be stalled; retry the request. '
        + 'Increase qoderBridge.sdkIdleTimeoutMs if long reasoning is expected.',
      );
      this.diagnostics?.event('cli_idle_timeout', {
        sessionId: this.sessionId,
        status: 'timeout',
        timeoutMs: this.idleTimeoutMs,
      });
      this.failSession(error);
      this.signalStop();
      void this.close().catch(() => undefined);
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private disarmIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private touchProgress(): void {
    if (this.boundaryWaiter && !this.awaitingHostTool) {
      this.armIdleTimer();
    }
  }

  private signalStop(): void {
    if (!this.child || this.exited) return;
    this.sendSignal('SIGTERM');
    if (this.killTimer === undefined) {
      this.killTimer = setTimeout(() => {
        this.killTimer = undefined;
        if (!this.exited) this.sendSignal('SIGKILL');
      }, this.killGraceMs);
      this.killTimer.unref?.();
    }
  }

  private sendSignal(signal: NodeJS.Signals): void {
    if (!this.child || this.exited) return;
    this.diagnostics?.event('cli_signal', {
      sessionId: this.sessionId,
      status: signal,
    });
    if (process.platform !== 'win32' && this.childPid) {
      try {
        process.kill(-this.childPid, signal);
        return;
      } catch {
        // Fall back to signalling the direct child below.
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      // The process may have exited between the check and the signal.
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split(/\r?\n/);
    this.stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) this.handleStdoutLine(line);
  }

  private flushStdout(): void {
    if (!this.stdoutBuffer) return;
    const remaining = this.stdoutBuffer;
    this.stdoutBuffer = '';
    this.handleStdoutLine(remaining);
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      this.diagnostics?.event('cli_invalid_line', {
        sessionId: this.sessionId,
        status: 'ignored',
        textLength: trimmed.length,
      });
      return;
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    this.handleEvent(event as Record<string, unknown>);
  }

  private handleStderrChunk(chunk: string): void {
    const lines = chunk.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.stderrTail.push(trimmed.slice(0, 500));
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    }
  }

  private thinkingId(index: number): string {
    return `${this.sessionId}-thinking-${index}-${this.thinkingSequence++}`;
  }

  private streamThinking(index: number, text: string): void {
    if (!text) return;
    this.touchProgress();
    const id = this.thinkingIds.get(index) ?? this.thinkingId(index);
    this.thinkingIds.set(index, id);
    this.streamedThinking.add(index);
    this.currentSink?.onThinkingDelta?.(text, id);
  }

  private handleEvent(event: Record<string, unknown>): void {
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'system') {
      const subtype = typeof event.subtype === 'string' ? event.subtype : '';
      if (subtype === 'init') {
        if (Array.isArray(event.tools)) {
          this.initTools = event.tools
            .map((tool) => {
              if (typeof tool === 'string') return tool;
              if (tool && typeof tool === 'object') {
                const name = (tool as { name?: unknown }).name;
                return typeof name === 'string' ? name : '';
              }
              return '';
            })
            .filter(Boolean);
        }
        if (typeof event.model === 'string') this.initModelId = event.model;
        this.diagnostics?.event('cli_init', {
          sessionId: this.sessionId,
          model: this.initModel,
          status: 'ready',
          toolCount: this.initTools.length,
        });
        this.touchProgress();
      } else if (subtype === 'api_retry') {
        this.touchProgress();
      }
      return;
    }

    if (type === 'stream_event') {
      const inner = event.event;
      if (!inner || typeof inner !== 'object') return;
      const innerRecord = inner as Record<string, unknown>;
      const index = typeof innerRecord.index === 'number' && Number.isSafeInteger(innerRecord.index)
        ? innerRecord.index : 0;
      if (innerRecord.type === 'message_start') {
        this.thinkingIds.clear();
        this.streamedThinking.clear();
        return;
      }
      if (innerRecord.type === 'content_block_start') {
        const block = innerRecord.content_block as Record<string, unknown> | undefined;
        if (block?.type === 'thinking') {
          this.streamedThinking.delete(index);
          this.thinkingIds.set(index, this.thinkingId(index));
          if (typeof block.thinking === 'string') this.streamThinking(index, block.thinking);
        }
        return;
      }
      if (innerRecord.type === 'content_block_stop') {
        // Keep the streamed indices until the assistant snapshot has been deduplicated.
        this.thinkingIds.delete(index);
        return;
      }
      const delta = innerRecord.delta;
      if (!delta || typeof delta !== 'object') return;
      const deltaRecord = delta as Record<string, unknown>;
      const deltaType = typeof deltaRecord.type === 'string' ? deltaRecord.type : '';
      if (deltaType === 'text_delta' && typeof deltaRecord.text === 'string' && deltaRecord.text.length > 0) {
        this.touchProgress();
        this.currentSink?.onTextDelta(deltaRecord.text);
      } else if (deltaType === 'thinking_delta') {
        const thinking = typeof deltaRecord.thinking === 'string'
          ? deltaRecord.thinking
          : (typeof deltaRecord.text === 'string' ? deltaRecord.text : '');
        this.thinkingDeltaCount++;
        this.thinkingDeltaLength += thinking.length;
        this.streamThinking(index, thinking);
      } else if (deltaType === 'input_json_delta') {
        const partial = typeof deltaRecord.partial_json === 'string' ? deltaRecord.partial_json : '';
        if (partial.length > 0) this.touchProgress();
      } else if (deltaType === 'signature_delta') {
        const signature = typeof deltaRecord.signature === 'string' ? deltaRecord.signature : '';
        if (signature.length > 0) this.touchProgress();
      }
      return;
    }

    if (type === 'assistant') {
      const message = event.message && typeof event.message === 'object'
        ? event.message as Record<string, unknown>
        : undefined;
      const content = Array.isArray(message?.content) ? message.content : [];
      if (content.length > 0) this.touchProgress();
      const partials = usePartialMessages(this.options.includePartialMessages, this.capabilities);
      for (const [index, rawBlock] of content.entries()) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          if (!this.streamedThinking.has(index)) {
            this.currentSink?.onThinkingDelta?.(block.thinking, this.thinkingId(index));
          }
        } else if (!partials && block.type === 'text' && typeof block.text === 'string' && block.text) {
          this.currentSink?.onTextDelta(block.text);
        }
      }
      return;
    }

    if (type === 'result') {
      this.handleResultEvent(event);
    }
  }

  private handleResultEvent(event: Record<string, unknown>): void {
    const subtype = typeof event.subtype === 'string' ? event.subtype : '';
    const totalCreditsValue = event.total_credits;
    const totalCredits = typeof totalCreditsValue === 'number' && Number.isFinite(totalCreditsValue)
      ? totalCreditsValue
      : undefined;
    const numTurns = typeof event.num_turns === 'number' && Number.isFinite(event.num_turns)
      ? event.num_turns
      : undefined;
    const durationMs = typeof event.duration_ms === 'number' && Number.isFinite(event.duration_ms)
      ? event.duration_ms
      : undefined;
    const telemetry: CliResultTelemetry = {
      subtype: subtype || 'unknown',
      result: typeof event.result === 'string' ? event.result : undefined,
      totalCredits,
      modelUsage: event.modelUsage,
      usage: event.usage,
      permissionDenials: Array.isArray(event.permission_denials) ? event.permission_denials : undefined,
      numTurns,
      durationMs,
    };
    this.lastTelemetry = telemetry;
    try {
      this.options.onResult?.(telemetry);
    } catch {
      // Telemetry consumers must not break the stream.
    }
    const isSuccess = (subtype === 'success' || subtype === '') && event.is_error !== true;
    if (isSuccess) {
      const text = typeof event.result === 'string' ? event.result : '';
      this.diagnostics?.event('cli_result', {
        sessionId: this.sessionId,
        model: this.initModel,
        status: 'success',
        durationMs,
      });
      this.deliverBoundary({ kind: 'done', text, credits: totalCredits });
      return;
    }
    const errors = Array.isArray(event.errors)
      ? event.errors
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .join('\n')
          .trim()
      : '';
    const message = errors || (typeof event.result === 'string' && event.result.trim()
      ? event.result.trim()
      : `Qoder returned an execution error (${subtype || 'error'}).`);
    const error = new Error(message);
    this.finalBoundaryEmitted = true;
    this.diagnostics?.event('cli_result', {
      sessionId: this.sessionId,
      model: this.initModel,
      status: 'error',
      durationMs,
      ...errorMetadata(error),
    });
    this.failSession(error);
    this.signalStop();
  }

  private cleanupWorkDir(): void {
    const dir = this.workDir;
    this.workDir = undefined;
    if (!dir) return;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      this.diagnostics?.event('workdir_cleanup_failed', {
        sessionId: this.sessionId,
        status: 'error',
      });
    }
  }
}
