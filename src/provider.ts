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
import { readConfig } from './config.js';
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
  selectNativeTools,
  type NativeToolDescriptor,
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
}

interface UsageCacheEntry {
  readonly key: string;
  readonly usage: UsageInfo | null;
  readonly fetchedAt: number;
}

function deduplicateModels(
  descriptors: readonly QoderModelDescriptor[],
): QoderModelInformation[] {
  const seen = new Set<string>();
  const models: QoderModelInformation[] = [];
  for (const descriptor of descriptors) {
    if (seen.has(descriptor.id)) {
      continue;
    }
    seen.add(descriptor.id);
    models.push(descriptorToInformation(descriptor));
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
    const loaded = await this.getModels(true);
    this.changeEmitter.fire();
    return loaded.loadedFromQoder;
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
        if (this.disposed || generation !== this.metadataGeneration || pat !== currentPat) return null;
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

    const abortController = new AbortController();
    const config = readConfig();
    const diagnostics = new BridgeDiagnostics(config.debugLogging, this.diagnosticWriter);
    diagnostics.event('request_started', { status: 'started', model: model.id });
    if (token.isCancellationRequested) throw new Error('Qoder request cancelled.');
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
      const tracked = trackedNativeSession;
      if (tracked) {
        await this.continueNativeSession(
          tracked.session,
          nativeToolResult,
          progress,
          token,
          diagnostics,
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
      for (const tracked of this.nativeSessions.values()) {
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
        await this.continueNativeSession(
          tracked.session,
          terminalResult,
          progress,
          token,
          diagnostics,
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
      await this.startNativeSession(
        pat,
        workspaceFolder.uri.fsPath,
        modelOptions,
        model.maxInputTokens,
        config,
        messages,
        selectNativeTools(options.tools, config.maxNativeTools),
        progress,
        token,
        diagnostics,
      );
      return;
    }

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
    this.usageCache = undefined;
    this.changeEmitter.dispose();
    this.usageEmitter.dispose();
    void this.metadataSession.close();
    for (const tracked of this.nativeSessions.values()) {
      void tracked.session.cancel('Qoder native tool provider disposed.');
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
      void session.cancel();
    });
    try {
      if (token.isCancellationRequested) {
        await session.cancel();
        throw new Error('Qoder native tool request cancelled.');
      }
      const boundary = await session.start(progress);
      this.trackNativeBoundary(session, boundary, progress, diagnostics);
      if (boundary.kind === 'done') {
        await session.close();
      }
    } catch (error) {
      diagnostics.event('native_session_error', {
        sessionId: session.sessionId,
        status: 'error',
        ...errorMetadata(error),
      });
      await session.cancel();
      throw error;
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
  ): Promise<void> {
    diagnostics.event('provider_continue', {
      sessionId: session.sessionId,
      callId: result.callId,
      status: 'started',
      textLength: result.text.length,
      isError: result.isError,
    });
    const cancellation = token.onCancellationRequested(() => {
      void session.cancel();
    });
    try {
      if (token.isCancellationRequested) {
        await session.cancel();
        throw new Error('Qoder native tool request cancelled.');
      }
      const boundary = await session.continueWithToolResult(result, progress);
      this.removeNativeSession(session);
      this.trackNativeBoundary(session, boundary, progress, diagnostics);
      if (boundary.kind === 'done') {
        await session.close();
      }
    } catch (error) {
      diagnostics.event('native_session_error', {
        sessionId: session.sessionId,
        callId: result.callId,
        status: 'error',
        ...errorMetadata(error),
      });
      this.removeNativeSession(session);
      await session.cancel();
      throw error;
    } finally {
      cancellation.dispose();
    }
  }

  private trackNativeBoundary(
    session: NativeQoderSession,
    boundary: NativeSessionBoundary,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    diagnostics: BridgeDiagnostics,
  ): void {
    if (boundary.kind === 'tool_call') {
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
      this.nativeSessions.set(boundary.invocation.callId, {
        session,
        invocation: boundary.invocation,
      });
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
    this.selectMetadataAccount(pat && cwd ? `${cwd}\u0000${pat}` : undefined);
    const generation = this.metadataGeneration;
    if (this.disposed || !pat || !cwd) {
      return { models: deduplicateModels(fallbackModelDescriptors()), loadedFromQoder: false };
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
        models: this.cachedModels ?? deduplicateModels(fallbackModelDescriptors()),
        loadedFromQoder: this.cachedModels ? this.cachedLoadedFromQoder : false,
      };
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const promise = this.loadModels(pat, cwd)
      .then(async (result) => {
        const currentPat = await this.tokenStore.get();
        if (this.disposed || generation !== this.metadataGeneration ||
            pat !== currentPat) {
          return this.getModels(false, false);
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
    if (key === this.metadataKey) return;
    this.metadataKey = key;
    this.metadataGeneration += 1;
    this.cachedModels = undefined;
    this.cachedLoadedFromQoder = false;
    this.cacheExpiresAt = 0;
    this.inFlight = undefined;
    this.usageCache = undefined;
    this.usageInFlight = undefined;
    void this.metadataSession.close();
  }

  private async loadModels(pat: string, cwd: string): Promise<CatalogLoadResult> {
    try {
      const catalog = await this.metadataSession.getAvailableModels(
        pat,
        cwd,
      );
      const models = deduplicateModels(catalogToDescriptors(catalog));
      if (models.length > 0) {
        return { models, loadedFromQoder: true };
      }
    } catch {
      // Keep the provider visible even if the account catalog is temporarily
      // unavailable. The next refresh retries the live catalog.
    }

    return {
      models: deduplicateModels(fallbackModelDescriptors()),
      loadedFromQoder: false,
    };
  }
}
