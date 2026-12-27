import * as vscode from 'vscode';
import {
  accessToken,
  query,
  type Query,
  type SDKMessage,
  type SDKResultMessage,
  type UsageInfo,
} from '@qoder-ai/qoder-agent-sdk';
import { QoderActivityTracker } from './activity.js';
import { DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS, readConfig } from './config.js';
import { BridgeDiagnostics, errorMetadata, type DiagnosticWriter } from './diagnostics.js';
import {
  buildModelQueryOptions,
  catalogToDescriptors,
  fallbackModelDescriptors,
  type QoderModelDescriptor,
} from './modelCatalog.js';
import { QoderMetadataSession } from './modelCatalogService.js';
import {
  estimateTokens,
  hasImageInput,
  messagesToPrompt,
} from './messageAdapter.js';
import type { ActiveEditorReference } from './referenceAdapter.js';
import {
  descriptorToInformation,
  type QoderModelInformation,
} from './modelInformation.js';
import {
  hasNativeToolLoopTools,
  isNativeToolCallId,
  latestNativeToolResult,
  NativeQoderSession,
  recoveredNativeToolCall,
  terminalNotificationToolResult,
  type NativeToolInvocation,
  type NativeToolResult,
  type NativeSessionBoundary,
} from './nativeToolLoop.js';
import {
  selectNativeToolsWithReport,
  type NativeToolDescriptor,
  type NativeToolSelectionReport,
} from './nativeToolPolicy.js';
import { SdkProgressDeadline, waitForSdkMessage } from './sdkIdleTimeout.js';
import { TokenStore } from './tokenStore.js';
import {
  createTodoSyncCall,
  inspectTodoState,
  todoSyncResult,
  withoutTodoSync,
} from './todoSync.js';

const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
const FALLBACK_CACHE_TTL_MS = 5 * 1000;
const USAGE_CACHE_TTL_MS = 30 * 1000;
export const MAX_NATIVE_SESSIONS = 16;
// Without host tools there is no VS Code approval boundary. Keep this path
// text-only even if the SDK or local Qoder settings offer built-in tools.
export const TEXT_ONLY_FALLBACK_TOOL_POLICY = {
  tools: [] as string[],
  permissionMode: 'default' as const,
  settingSources: [] as [],
  strictMcpConfig: true,
  canUseTool: async () => ({
    behavior: 'deny' as const,
    message: 'Tool use requires VS Code Chat host tools.',
  }),
};
const REFERENCE_CUE_PATTERN =
  /引用|选中|这段|文件|代码|内容|查看|看看|读取|评审|审查|分析|参考|修改|修复|实现|review|file|selection|attached/i;
const CASUAL_PROMPT_PATTERN =
  /^(?:你好|您好|嗨|hi|hello|hey|谢谢|感谢|在吗)[\s!！,.。?？]*$/i;

function latestUserText(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== vscode.LanguageModelChatMessageRole.User) {
      continue;
    }
    return message.content
      .filter((part): part is vscode.LanguageModelTextPart =>
        part instanceof vscode.LanguageModelTextPart,
      )
      .map((part) => part.value)
      .join(' ')
      .trim();
  }
  return '';
}

function activeEditorReferenceFor(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): ActiveEditorReference | undefined {
  const editor = vscode.window?.activeTextEditor;
  if (!editor) {
    return undefined;
  }

  const prompt = latestUserText(messages);
  const selection = editor.selection;
  const hasSelection = !selection.isEmpty;
  const isReferenceRequest = REFERENCE_CUE_PATTERN.test(prompt);
  if ((!hasSelection && !isReferenceRequest) ||
      (hasSelection && CASUAL_PROMPT_PATTERN.test(prompt))) {
    return undefined;
  }

  const resource =
    editor.document.uri.scheme === 'file'
      ? editor.document.uri.fsPath
      : editor.document.uri.toString();
  if (!resource) {
    return undefined;
  }

  const range = hasSelection
    ? `lines ${selection.start.line + 1}-${Math.max(
        selection.start.line + 1,
        selection.end.line + 1,
      )}, columns ${selection.start.character}-${selection.end.character}`
    : undefined;
  let text: string | undefined;
  if (hasSelection) {
    try {
      text = editor.document.getText(selection);
    } catch {
      text = undefined;
    }
  }

  return { resource, range, text };
}

function promptOptionsFor(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  maxInlineChars: number,
  contextTokens: number,
) {
  return {
    maxInlineChars,
    // A character budget below the token limit leaves room for the SDK's
    // instructions, tool schemas, and non-ASCII tokenization variance.
    maxPromptChars: Number.isFinite(contextTokens) && contextTokens > 0
      ? Math.min(2_000_000, Math.floor(contextTokens * 0.75))
      : undefined,
    activeEditorReference: activeEditorReferenceFor(messages),
  };
}

interface CatalogLoadResult {
  readonly models: QoderModelInformation[];
  readonly loadedFromQoder: boolean;
}

export interface QoderCatalogSnapshot {
  readonly models: readonly QoderModelInformation[];
  readonly loadedFromQoder: boolean;
  readonly refreshedAt: number;
}

interface TrackedNativeSession {
  readonly session: NativeQoderSession;
  readonly invocation: NativeToolInvocation;
  readonly storedAt: number;
  readonly ttlMs: number;
}

interface UsageCacheEntry {
  readonly key: string;
  readonly usage: UsageInfo | null;
  readonly fetchedAt: number;
}

function deduplicateModels(
  descriptors: readonly QoderModelDescriptor[],
  maxTools?: number,
): QoderModelInformation[] {
  const seen = new Set<string>();
  const models: QoderModelInformation[] = [];
  for (const descriptor of descriptors) {
    if (seen.has(descriptor.id)) {
      continue;
    }
    seen.add(descriptor.id);
    models.push(descriptorToInformation(descriptor, { maxTools }));
  }
  return models;
}

function isResult(message: SDKMessage): message is SDKResultMessage {
  return message.type === 'result';
}

function textDelta(message: SDKMessage): string | undefined {
  if (message.type !== 'stream_event') {
    return undefined;
  }

  const event = message.event as { delta?: { type?: string; text?: string } };
  if (event.delta?.type !== 'text_delta') {
    return undefined;
  }
  return event.delta.text;
}

function resultError(message: SDKResultMessage): string {
  if (message.subtype === 'success') {
    return '';
  }
  return message.errors.join('\n') || 'Qoder returned an execution error.';
}

export function cancellationError(message: string): Error {
  const runtime = vscode as unknown as {
    CancellationError?: new (message?: string) => unknown;
  };
  const CancellationErrorCtor = runtime.CancellationError;
  if (typeof CancellationErrorCtor === 'function') {
    try {
      const error = new CancellationErrorCtor(message);
      if (error instanceof Error) {
        if (error.name === 'Error') {
          try {
            error.name = 'CancellationError';
          } catch {
            // Keep the host error if the name is read-only.
          }
        }
        if (error.message !== message) {
          try {
            error.message = message;
          } catch {
            // Keep the host's cancellation message if it is read-only.
          }
        }
        return error;
      }
    } catch {
      // Fall through to a plain Error on partially mocked hosts.
    }
  }
  const error = new Error(message);
  error.name = 'CancellationError';
  return error;
}

type LanguageModelThinkingPartConstructor =
  new (value: string) => vscode.LanguageModelResponsePart;

function languageModelThinkingPartConstructor():
  | LanguageModelThinkingPartConstructor
  | undefined {
  const runtime = vscode as unknown as { LanguageModelThinkingPart?: unknown };
  return typeof runtime.LanguageModelThinkingPart === 'function'
    ? runtime.LanguageModelThinkingPart as LanguageModelThinkingPartConstructor
    : undefined;
}

/** Runtime probe for hosts newer than @types/vscode 1.106. */
export function supportsLanguageModelThinkingPart(): boolean {
  return languageModelThinkingPartConstructor() !== undefined;
}

/** Build a thinking part only when the host runtime exposes the constructor. */
export function createLanguageModelThinkingPart(
  value: string,
): vscode.LanguageModelResponsePart | undefined {
  const ThinkingPart = languageModelThinkingPartConstructor();
  if (!ThinkingPart) {
    return undefined;
  }
  try {
    return new ThinkingPart(value);
  } catch {
    return undefined;
  }
}

/** Extract a raw SDK thinking delta; callers decide whether to display it. */
export function thinkingDelta(message: SDKMessage): string | undefined {
  if (message.type !== 'stream_event') {
    return undefined;
  }
  const event = message.event as {
    delta?: { type?: string; thinking?: string; text?: string };
  };
  if (event.delta?.type !== 'thinking_delta') {
    return undefined;
  }
  if (typeof event.delta.thinking === 'string') {
    return event.delta.thinking;
  }
  return typeof event.delta.text === 'string' ? event.delta.text : undefined;
}

/**
 * Text-only thinking hook reserved for Wave 2 wiring once VS Code 1.146
 * confirms LanguageModelThinkingPart. Older hosts safely return false.
 */
export function reportThinkingDelta(
  progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  message: SDKMessage,
): boolean {
  const delta = thinkingDelta(message);
  if (!delta) {
    return false;
  }
  const part = createLanguageModelThinkingPart(delta);
  if (!part) {
    return false;
  }
  progress.report(part);
  return true;
}

export class QoderModelProvider
  implements
    vscode.LanguageModelChatProvider<QoderModelInformation>,
    vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly usageEmitter = new vscode.EventEmitter<void>();
  private cachedModels: QoderModelInformation[] | undefined;
  private cachedLoadedFromQoder = false;
  private cacheExpiresAt = 0;
  private inFlight: Promise<CatalogLoadResult> | undefined;
  private metadataKey: string | undefined;
  private metadataGeneration = 0;
  private disposed = false;
  private readonly metadataSession = new QoderMetadataSession();
  private usageCache: UsageCacheEntry | undefined;
  private usageInFlight:
    | { readonly key: string; readonly promise: Promise<UsageInfo | null> }
    | undefined;
  private readonly nativeSessions = new Map<string, TrackedNativeSession>();
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly warnedToolThresholds = new Set<number>();

  public readonly onDidChangeLanguageModelChatInformation =
    this.changeEmitter.event;
  public readonly onDidChangeUsage = this.usageEmitter.event;

  public constructor(
    private readonly tokenStore: TokenStore,
    private readonly diagnosticWriter?: DiagnosticWriter,
  ) {}

  public async provideLanguageModelChatInformation(
    _options: vscode.PrepareLanguageModelChatModelOptions,
    token: vscode.CancellationToken,
  ): Promise<QoderModelInformation[]> {
    if (token.isCancellationRequested) {
      return [];
    }
    return (await this.getModels(false)).models;
  }

  /** Clear the cache, reload the account catalog, and notify VS Code. */
  public async refreshModels(): Promise<boolean> {
    this.cachedModels = undefined;
    this.cachedLoadedFromQoder = false;
    this.cacheExpiresAt = 0;
    try {
      const loaded = await this.getModels(true);
      return loaded.loadedFromQoder;
    } finally {
      if (!this.disposed) {
        this.changeEmitter.fire();
      }
    }
  }

  /** Return the same live/fallback catalog exposed to VS Code's model picker. */
  public async getCatalogSnapshot(
    force = false,
    allowNetwork = true,
  ): Promise<QoderCatalogSnapshot> {
    const result = await this.getModels(force, allowNetwork);
    return {
      models: result.models,
      loadedFromQoder: result.loadedFromQoder,
      refreshedAt: Date.now(),
    };
  }

  public async fetchUsage(
    pat: string,
    cwd: string,
    options: { readonly force?: boolean } = {},
  ): Promise<UsageInfo | null> {
    const key = `${cwd}\u0000${pat}`;
    const currentPat = await this.tokenStore.get();
    if (this.disposed || pat !== currentPat) return null;
    this.selectMetadataAccount(key);
    const generation = this.metadataGeneration;
    const force = options.force === true;
    const cached = this.usageCache;
    if (
      !force &&
      cached?.key === key &&
      Date.now() - cached.fetchedAt < USAGE_CACHE_TTL_MS
    ) {
      return cached.usage;
    }

    if (this.usageInFlight?.key === key) {
      return this.usageInFlight.promise;
    }

    const promise = this.metadataSession.getUsageInfo(pat, cwd)
      .then(async (usage) => {
        const currentPat = await this.tokenStore.get();
        if (
          this.disposed ||
          generation !== this.metadataGeneration ||
          this.metadataKey !== key ||
          pat !== currentPat
        ) {
          return null;
        }
        this.usageCache = { key, usage, fetchedAt: Date.now() };
        this.usageEmitter.fire();
        return usage;
      })
      .finally(() => {
        if (this.usageInFlight?.promise === promise) this.usageInFlight = undefined;
      });
    this.usageInFlight = { key, promise };
    return promise;
  }

  public getCachedUsage(
    pat: string,
    cwd: string,
  ): { readonly usage: UsageInfo | null; readonly fetchedAt: number } | undefined {
    const cached = this.usageCache;
    return cached?.key === `${cwd}\u0000${pat}`
      ? { usage: cached.usage, fetchedAt: cached.fetchedAt }
      : undefined;
  }

  public async provideLanguageModelChatResponse(
    model: QoderModelInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const todoSync = todoSyncResult(messages);
    if (todoSync?.phase === 'restore') messages = withoutTodoSync(messages);
    const pat = await this.tokenStore.get();
    if (!pat) {
      throw new Error(
        'Qoder PAT is not configured. Run "Qoder: Set Personal Access Token" first.',
      );
    }
    if (!vscode.workspace.isTrusted) {
      throw new Error('Trust the current VS Code workspace before using Qoder.');
    }

    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('Open a workspace folder before using Qoder.');
    }
    if (hasImageInput(messages) && model.capabilities.imageInput !== true) {
      throw new Error(
        'The selected Qoder model does not support image input. Select a model marked as vision-capable and retry.',
      );
    }

    const config = readConfig();
    const diagnostics = new BridgeDiagnostics(config.debugLogging, this.diagnosticWriter);
    diagnostics.event('request_started', { status: 'started', model: model.id });
    if (token.isCancellationRequested) {
      throw cancellationError('Qoder request cancelled.');
    }
    if (todoSync) {
      diagnostics.event('todo_sync_returned', { status: todoSync.phase, isError: !todoSync.success });
      if (todoSync.phase === 'finish') {
        // Pre-release sessions can replay this callback after an upgrade.
        // Copilot treats an empty provider response as a retryable error.
        progress.report(new vscode.LanguageModelTextPart(
          todoSync.success ? '任务状态已同步。' : '任务状态同步失败。',
        ));
        return;
      }
    }
    const todoState = config.nativeToolLoop && options.tools?.some((tool) => tool.name === 'manage_todo_list')
      ? inspectTodoState(messages) : undefined;
    const activity = config.showActivity ? new QoderActivityTracker() : undefined;
    const modelOverride = config.modelOverrides[model.id];
    const modelOptions = buildModelQueryOptions(model, {
      contextWindow: modelOverride?.contextWindow,
      // Each model card owns its context/effort override. With no override,
      // use the largest advertised context and let Qoder choose its effort.
      contextWindowPolicy: 'maximum',
      reasoningEffort: modelOverride?.reasoningEffort ?? 'auto',
    });

    const nativeToolResult = latestNativeToolResult(messages);
    this.pruneNativeSessions();
    const trackedNativeSession = nativeToolResult
      ? this.nativeSessions.get(nativeToolResult.callId)
      : undefined;
    if (nativeToolResult) {
      diagnostics.event('tool_result_received', {
        callId: nativeToolResult.callId,
        sessionId: trackedNativeSession?.session.sessionId,
        status: nativeToolResult.isError ? 'error' : 'success',
        textLength: nativeToolResult.text.length,
        isError: nativeToolResult.isError,
      });
    }
    if (config.nativeToolLoop && nativeToolResult) {
      if (!isNativeToolCallId(nativeToolResult.callId)) {
        throw new Error('Invalid Qoder native tool call id. Retry the request.');
      }
      const tracked = this.claimNativeSession(nativeToolResult.callId);
      if (tracked) {
        await this.continueNativeSession(
          tracked.session,
          nativeToolResult,
          progress,
          token,
          diagnostics,
          config.nativeToolResultTimeoutMs,
        );
        return;
      }
      // VS Code can replay the last ToolResult after a provider error or an
      // extension-host restart. The old in-memory Qoder query cannot be
      // resumed, so fall through and rebuild a session from the transcript
      // and current workspace state instead of trapping Try Again in an
      // unrecoverable "session expired" loop.
    }

    if (config.nativeToolLoop) {
      for (const [callId, tracked] of [...this.nativeSessions.entries()]) {
        const terminalResult = terminalNotificationToolResult(
          messages,
          tracked.invocation,
        );
        if (!terminalResult) {
          continue;
        }
        diagnostics.event('tool_result_received', {
          callId: terminalResult.callId,
          sessionId: tracked.session.sessionId,
          status: terminalResult.isError ? 'error' : 'success',
          textLength: terminalResult.text.length,
          isError: terminalResult.isError,
          boundary: 'terminal_notification',
        });
        // Claim before awaiting so a concurrent request cannot continue the
        // same native session twice.
        this.nativeSessions.delete(callId);
        await this.continueNativeSession(
          tracked.session,
          terminalResult,
          progress,
          token,
          diagnostics,
          config.nativeToolResultTimeoutMs,
        );
        return;
      }
    }

    if (config.nativeToolLoop && hasNativeToolLoopTools(options.tools)) {
      if (!todoSync && !nativeToolResult && todoState?.restore) {
        progress.report(createTodoSyncCall(todoState.restore, 'restore'));
        diagnostics.event('todo_sync_requested', { status: 'restore', todoCount: todoState.restore.length });
        return;
      }
      const report = selectNativeToolsWithReport(options.tools, config.maxNativeTools);
      const nativeTools = report.selected;
      this.reportNativeToolLimit(report, diagnostics);
      await this.startNativeSession(
        pat,
        workspaceFolder.uri.fsPath,
        modelOptions,
        model.maxInputTokens,
        config,
        messages,
        nativeTools,
        progress,
        token,
        diagnostics,
      );
      return;
    }

    const abortController = new AbortController();
    this.activeAbortControllers.add(abortController);
    let q: Query | undefined;
    let streamedText = false;
    let finalText = '';
    let executionError = '';

    try {
      if (activity) {
        progress.report(new vscode.LanguageModelTextPart(activity.begin()));
      }

      q = query({
        prompt: messagesToPrompt(
          messages,
          promptOptionsFor(
            messages,
            config.maxInlineReferenceChars,
            Number(modelOptions.extraArgs?.['context-window'] ?? model.maxInputTokens),
          ),
        ),
        options: {
          auth: accessToken(pat),
          cwd: workspaceFolder.uri.fsPath,
          model: modelOptions.model,
          extraArgs: modelOptions.extraArgs
            ? { ...modelOptions.extraArgs }
            : undefined,
          ...TEXT_ONLY_FALLBACK_TOOL_POLICY,
          maxTurns: config.maxTurns,
          includePartialMessages: config.includePartialMessages,
          includeHookEvents: config.showActivity,
          abortController,
        },
      });

      const cancellation = token.onCancellationRequested(() => {
        abortController.abort();
      });
      if (token.isCancellationRequested) {
        abortController.abort();
      }

      try {
        const stream = q[Symbol.asyncIterator]();
        const deadline = new SdkProgressDeadline(config.sdkIdleTimeoutMs);
        while (true) {
          const next = await waitForSdkMessage(
            () => stream.next(),
            deadline.remainingMs(),
            () => {
              diagnostics.event('sdk_idle_timeout', {
                status: 'error',
                boundary: 'text_only',
                timeoutMs: config.sdkIdleTimeoutMs,
              });
              abortController.abort();
            },
            abortController.signal,
            config.sdkIdleTimeoutMs,
          );
          if (next.done) {
            break;
          }
          const message = next.value;
          deadline.observe(message);
          if (activity) {
            for (const update of activity.consume(message)) {
              progress.report(new vscode.LanguageModelTextPart(update));
            }
          }

          const delta = textDelta(message);
          if (delta) {
            streamedText = true;
            progress.report(new vscode.LanguageModelTextPart(delta));
          } else {
            reportThinkingDelta(progress, message);
          }

          if (isResult(message)) {
            if (message.subtype === 'success') {
              finalText = message.result;
            } else {
              executionError = resultError(message);
            }
            // A result is terminal even if the SDK keeps the transport open.
            break;
          }
        }
      } catch (error) {
        if (this.disposed) {
          throw cancellationError('Qoder provider disposed.');
        }
        if (token.isCancellationRequested) {
          throw cancellationError('Qoder request cancelled.');
        }
        throw error;
      } finally {
        cancellation.dispose();
      }

      if (executionError) {
        throw new Error(executionError);
      }
      if (!streamedText && finalText) {
        progress.report(new vscode.LanguageModelTextPart(finalText));
      }
    } finally {
      this.activeAbortControllers.delete(abortController);
      if (q) {
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            q.close().catch(() => undefined),
            new Promise<void>((resolve) => {
              closeTimer = setTimeout(resolve, 2_000);
            }),
          ]);
        } finally {
          if (closeTimer) clearTimeout(closeTimer);
        }
      }
    }
  }

  public provideTokenCount(
    _model: QoderModelInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Thenable<number> {
    return Promise.resolve(estimateTokens(text));
  }

  public dispose(): void {
    this.disposed = true;
    this.metadataGeneration += 1;
    this.cachedModels = undefined;
    this.cachedLoadedFromQoder = false;
    this.cacheExpiresAt = 0;
    this.inFlight = undefined;
    this.usageCache = undefined;
    this.usageInFlight = undefined;
    for (const controller of this.activeAbortControllers) {
      try {
        controller.abort();
      } catch {
        // Abort failures must not block cleanup.
      }
    }
    this.activeAbortControllers.clear();
    this.changeEmitter.dispose();
    this.usageEmitter.dispose();
    try {
      void this.metadataSession.close().catch(() => undefined);
    } catch {
      // Metadata cleanup failures must not escape dispose().
    }
    for (const tracked of this.nativeSessions.values()) {
      this.cancelNativeSession(
        tracked.session,
        'Qoder native tool provider disposed.',
      );
    }
    this.nativeSessions.clear();
  }

  private async startNativeSession(
    pat: string,
    cwd: string,
    modelOptions: ReturnType<typeof buildModelQueryOptions>,
    maxInputTokens: number,
    config: ReturnType<typeof readConfig>,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    nativeTools: readonly NativeToolDescriptor[],
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
    diagnostics: BridgeDiagnostics,
  ): Promise<void> {
    const session = new NativeQoderSession({
      pat,
      cwd,
      model: modelOptions.model,
      extraArgs: modelOptions.extraArgs,
      maxTurns: config.maxTurns,
      nativeToolResultTimeoutMs: config.nativeToolResultTimeoutMs,
      sdkIdleTimeoutMs: config.sdkIdleTimeoutMs,
      onClosed: (closedSession) => {
        this.removeNativeSession(closedSession);
      },
      onToolTimeout: (toolName, timeoutMs) => {
        const seconds = Math.ceil(timeoutMs / 1000);
        if (vscode.window) {
          void Promise.resolve(vscode.window.showWarningMessage(
            `Qoder: VS Code tool "${toolName}" did not return within ${seconds}s. ` +
            'The tool may still be running; check its status before retrying.',
          )).catch(() => undefined);
        }
      },
      diagnostics,
      recoveredToolCall: recoveredNativeToolCall(messages, latestNativeToolResult(messages)),
      prompt: messagesToPrompt(
        messages,
        promptOptionsFor(
          messages,
          config.maxInlineReferenceChars,
          Number(modelOptions.extraArgs?.['context-window'] ?? maxInputTokens),
        ),
      ),
      nativeTools,
    });

    const cancellation = token.onCancellationRequested(() => {
      this.cancelNativeSession(
        session,
        'Qoder native tool request cancelled.',
      );
    });
    try {
      if (token.isCancellationRequested) {
        await session.cancel().catch(() => undefined);
        throw cancellationError('Qoder native tool request cancelled.');
      }
      const boundary = await session.start(progress);
      this.trackNativeBoundary(
        session,
        boundary,
        progress,
        diagnostics,
        config.nativeToolResultTimeoutMs,
      );
      if (boundary.kind === 'done') {
        await session.close().catch(() => undefined);
      }
    } catch (error) {
      const failure = token.isCancellationRequested
        ? cancellationError('Qoder native tool request cancelled.')
        : error;
      diagnostics.event('native_session_error', {
        sessionId: session.sessionId,
        status: 'error',
        ...errorMetadata(failure),
      });
      await session.cancel().catch(() => undefined);
      throw failure;
    } finally {
      cancellation.dispose();
    }
  }

  private async continueNativeSession(
    session: NativeQoderSession,
    result: NativeToolResult,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
    diagnostics: BridgeDiagnostics,
    nativeToolResultTimeoutMs = DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
  ): Promise<void> {
    diagnostics.event('provider_continue', {
      sessionId: session.sessionId,
      callId: result.callId,
      status: 'started',
      textLength: result.text.length,
      isError: result.isError,
    });
    const cancellation = token.onCancellationRequested(() => {
      this.cancelNativeSession(
        session,
        'Qoder native tool request cancelled.',
      );
    });
    try {
      if (token.isCancellationRequested) {
        await session.cancel().catch(() => undefined);
        throw cancellationError('Qoder native tool request cancelled.');
      }
      const boundary = await session.continueWithToolResult(result, progress);
      this.removeNativeSession(session);
      this.trackNativeBoundary(
        session,
        boundary,
        progress,
        diagnostics,
        nativeToolResultTimeoutMs,
      );
      if (boundary.kind === 'done') {
        await session.close().catch(() => undefined);
      }
    } catch (error) {
      const failure = token.isCancellationRequested
        ? cancellationError('Qoder native tool request cancelled.')
        : error;
      diagnostics.event('native_session_error', {
        sessionId: session.sessionId,
        callId: result.callId,
        status: 'error',
        ...errorMetadata(failure),
      });
      this.removeNativeSession(session);
      await session.cancel().catch(() => undefined);
      throw failure;
    } finally {
      cancellation.dispose();
    }
  }

  private trackNativeBoundary(
    session: NativeQoderSession,
    boundary: NativeSessionBoundary,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    diagnostics: BridgeDiagnostics,
    nativeToolResultTimeoutMs = DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
  ): void {
    if (boundary.kind !== 'tool_call') {
      return;
    }
    progress.report(
      new vscode.LanguageModelToolCallPart(
        boundary.invocation.callId,
        boundary.invocation.name,
        boundary.invocation.input,
      ),
    );
    diagnostics.event('tool_call_emitted', {
      sessionId: session.sessionId,
      callId: boundary.invocation.callId,
      tool: boundary.invocation.name,
      status: 'emitted',
    });

    const now = Date.now();
    this.pruneNativeSessions(now);
    const callId = boundary.invocation.callId;
    const existing = this.nativeSessions.get(callId);
    if (existing) {
      this.nativeSessions.delete(callId);
      if (existing.session !== session) {
        this.closeNativeSessionSafely(existing.session);
        diagnostics.event('native_session_replaced', {
          callId,
          sessionId: existing.session.sessionId,
          status: 'replaced',
        });
      }
    }
    while (this.nativeSessions.size >= MAX_NATIVE_SESSIONS) {
      if (!this.evictOldestNativeSession()) {
        break;
      }
    }
    this.nativeSessions.set(callId, {
      session,
      invocation: boundary.invocation,
      storedAt: now,
      ttlMs: nativeToolResultTimeoutMs,
    });
  }

  private claimNativeSession(callId: string): TrackedNativeSession | undefined {
    const tracked = this.nativeSessions.get(callId);
    if (!tracked) {
      return undefined;
    }
    this.nativeSessions.delete(callId);
    return tracked;
  }

  private pruneNativeSessions(now = Date.now()): void {
    for (const [callId, tracked] of [...this.nativeSessions.entries()]) {
      const storedAt = typeof tracked.storedAt === 'number'
        ? tracked.storedAt
        : now;
      const ttlMs = typeof tracked.ttlMs === 'number' &&
          Number.isFinite(tracked.ttlMs) &&
          tracked.ttlMs > 0
        ? tracked.ttlMs
        : DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS;
      if (now - storedAt >= ttlMs) {
        this.nativeSessions.delete(callId);
        this.closeNativeSessionSafely(tracked.session);
      }
    }
  }

  private evictOldestNativeSession(): boolean {
    let oldestCallId: string | undefined;
    let oldestStoredAt = Number.POSITIVE_INFINITY;
    for (const [callId, tracked] of this.nativeSessions) {
      const storedAt = typeof tracked.storedAt === 'number'
        ? tracked.storedAt
        : 0;
      if (storedAt < oldestStoredAt) {
        oldestStoredAt = storedAt;
        oldestCallId = callId;
      }
    }
    if (oldestCallId === undefined) {
      return false;
    }
    const tracked = this.nativeSessions.get(oldestCallId);
    this.nativeSessions.delete(oldestCallId);
    if (tracked) {
      this.closeNativeSessionSafely(tracked.session);
    }
    return true;
  }

  private closeNativeSessionSafely(session: NativeQoderSession): void {
    try {
      void session.close().catch(() => undefined);
    } catch {
      // Session cleanup must not escape synchronously.
    }
  }

  private cancelNativeSession(
    session: NativeQoderSession,
    reason: string,
  ): void {
    try {
      void session.cancel(reason).catch(() => undefined);
    } catch {
      // Session cleanup must not surface as an unhandled rejection.
    }
  }

  private reportNativeToolLimit(
    report: NativeToolSelectionReport,
    diagnostics: BridgeDiagnostics,
  ): void {
    if (report.droppedCount === 0) {
      return;
    }
    if (this.warnedToolThresholds.has(report.limit)) {
      return;
    }
    this.warnedToolThresholds.add(report.limit);
    diagnostics.event('native_tools_truncated', {
      status: 'warning',
      toolCount: report.totalCount,
      selectedCount: report.selected.length,
      droppedCount: report.droppedCount,
      coreDropped: report.coreDropped,
      maxNativeTools: report.limit,
    });
    const coreNotice = report.coreDropped
      ? ' Some core coding tools were also dropped because the limit is smaller than the core tool set.'
      : '';
    const windowLike = (vscode as unknown as {
      window?: {
        showWarningMessage?: (message: string) => unknown;
      };
    }).window;
    if (windowLike && typeof windowLike.showWarningMessage === 'function') {
      try {
        void Promise.resolve(windowLike.showWarningMessage(
          `Qoder: ${report.totalCount} host tools exceed qoderBridge.maxNativeTools (${report.limit}); ` +
          `${report.selected.length} tools are exposed to Qoder.${coreNotice}`,
        )).catch(() => undefined);
      } catch {
        // Warning UI is best effort.
      }
    }
  }

  private removeNativeSession(session: NativeQoderSession): void {
    for (const [callId, candidate] of this.nativeSessions) {
      if (candidate.session === session) {
        this.nativeSessions.delete(callId);
      }
    }
  }

  private async getModels(
    force: boolean,
    allowNetwork = true,
  ): Promise<CatalogLoadResult> {
    const pat = await this.tokenStore.get();
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const key = pat && cwd ? `${cwd}\u0000${pat}` : undefined;
    const maxNativeTools = readConfig().maxNativeTools;
    this.selectMetadataAccount(key);
    const generation = this.metadataGeneration;
    if (this.disposed || !pat || !cwd) {
      return {
        models: deduplicateModels(fallbackModelDescriptors(), maxNativeTools),
        loadedFromQoder: false,
      };
    }
    const now = Date.now();
    if (!force && this.cachedModels && now < this.cacheExpiresAt) {
      return {
        models: this.cachedModels,
        loadedFromQoder: this.cachedLoadedFromQoder,
      };
    }

    if (!allowNetwork) {
      return {
        models: this.cachedModels ??
          deduplicateModels(fallbackModelDescriptors(), maxNativeTools),
        loadedFromQoder: this.cachedModels ? this.cachedLoadedFromQoder : false,
      };
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const promise = this.loadModels(pat, cwd, maxNativeTools)
      .then(async (result) => {
        const currentPat = await this.tokenStore.get();
        const currentCwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const currentKey = currentPat && currentCwd
          ? `${currentCwd}\u0000${currentPat}`
          : undefined;
        if (this.disposed) {
          return {
            models: deduplicateModels(fallbackModelDescriptors(), maxNativeTools),
            loadedFromQoder: false,
          };
        }
        if (generation !== this.metadataGeneration ||
            pat !== currentPat || key !== currentKey) {
          this.selectMetadataAccount(currentKey);
          return {
            models: this.cachedModels ??
              deduplicateModels(fallbackModelDescriptors(), maxNativeTools),
            loadedFromQoder: this.cachedModels
              ? this.cachedLoadedFromQoder
              : false,
          };
        }
        this.cachedModels = result.models;
        this.cachedLoadedFromQoder = result.loadedFromQoder;
        this.cacheExpiresAt =
          Date.now() +
          (result.loadedFromQoder
            ? CATALOG_CACHE_TTL_MS
            : FALLBACK_CACHE_TTL_MS);
        return result;
      })
      .finally(() => {
        if (this.inFlight === promise) this.inFlight = undefined;
      });
    this.inFlight = promise;
    return promise;
  }

  private selectMetadataAccount(key: string | undefined): void {
    if (this.disposed || key === this.metadataKey) return;
    this.metadataKey = key;
    this.metadataGeneration += 1;
    this.cachedModels = undefined;
    this.cachedLoadedFromQoder = false;
    this.cacheExpiresAt = 0;
    this.inFlight = undefined;
    this.usageCache = undefined;
    this.usageInFlight = undefined;
    try {
      void this.metadataSession.close().catch(() => undefined);
    } catch {
      // Metadata cleanup failures must not break account switching.
    }
  }

  private async loadModels(
    pat: string,
    cwd: string,
    maxNativeTools: number,
  ): Promise<CatalogLoadResult> {
    try {
      const catalog = await this.metadataSession.getAvailableModels(
        pat,
        cwd,
      );
      const models = deduplicateModels(
        catalogToDescriptors(catalog),
        maxNativeTools,
      );
      if (models.length > 0) {
        return { models, loadedFromQoder: true };
      }
    } catch {
      // Keep the provider visible even if the account catalog is temporarily
      // unavailable. The next refresh retries the live catalog.
    }

    return {
      models: deduplicateModels(fallbackModelDescriptors(), maxNativeTools),
      loadedFromQoder: false,
    };
  }
}
