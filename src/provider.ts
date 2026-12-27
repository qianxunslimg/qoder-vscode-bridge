import * as vscode from 'vscode';
import {
  CliSession,
  QODER_NATIVE_CALL_ID_PREFIX,
  type CliModelOptions,
  type CliPromptContent,
  type CliPromptContentBlock,
  type CliResultTelemetry,
  type CliSessionBoundary,
  type CliStreamSink,
  type NativeToolContent,
  type NativeToolResult,
} from './cliSession.js';
import {
  REASONING_EFFORTS,
  readConfig,
  type BridgeConfig,
  type ReasoningEffort,
} from './config.js';
import {
  BridgeDiagnostics,
  errorMetadata,
  textLength,
  type DiagnosticFields,
  type DiagnosticWriter,
} from './diagnostics.js';
import {
  estimateTokens,
  hasImageInput,
  messagesToPrompt,
  type QoderPromptInput,
} from './messageAdapter.js';
import {
  buildModelQueryOptions,
  effectiveInputTokens,
  fallbackModelDescriptors,
  modelDescriptorFromName,
  descriptorsFromMetadata,
  descriptorsFromModelNames,
  type ModelSelectionOptions,
  type QoderModelDescriptor,
} from './modelCatalog.js';
import { descriptorToInformation } from './modelInformation.js';
import { DEFAULT_PROMPT_CHAR_BUDGET } from './promptPolicy.js';
import {
  selectNativeToolsWithReport,
  type NativeToolSelectionReport,
} from './nativeToolPolicy.js';
import {
  authCacheKey,
  QoderCliClient,
  type CliProbeInfo,
  type CliStatus,
} from './qoderCli.js';
import { imageDataFromUnknown } from './referenceAdapter.js';
import type { QoderCreditsSnapshot } from './usageStatusBar.js';
import { usageSnapshotFromInfo, type UsageSnapshot } from './usagePresentation.js';

export const MAX_NATIVE_SESSIONS = 16;

export const TEXT_ONLY_FALLBACK_TOOL_POLICY = Object.freeze({
  builtInTools: [] as readonly string[],
  strictMcpConfig: true,
  summary: 'Requests without VS Code host tools run qodercli with --tools "" so no built-in tools are exposed.',
});

export interface QoderTokenSource {
  get(): Promise<string | undefined>;
}

export interface QoderCatalogSnapshot {
  readonly models: readonly QoderModelDescriptor[];
  readonly loadedFromQoder: boolean;
  readonly refreshedAt: number;
}

export interface QoderModelProviderOptions {
  readonly now?: () => number;
}

interface TrackedNativeSession {
  readonly callId: string;
  readonly session: CliSession;
  readonly storedAt: number;
}

interface CatalogCacheEntry {
  readonly key: string;
  readonly snapshot: QoderCatalogSnapshot;
  readonly expiresAt: number;
}

const CATALOG_TTL_MS = 5 * 60 * 1000;
const FALLBACK_CATALOG_TTL_MS = 5 * 1000;
const SESSION_TTL_MS = 35 * 60 * 1000;
const USAGE_TTL_MS = 30 * 1000;
const MIN_PICKER_CONTEXT_WINDOW = 1_024;
const MAX_PICKER_CONTEXT_WINDOW = 10_000_000;

type ThinkingPartConstructor = new (value: string, id?: string) => vscode.LanguageModelResponsePart;
type ThinkingReportStatus = 'reported' | 'unsupported' | 'constructor_error' | 'report_error';

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function cancellationError(): Error {
  const error = new Error('Qoder request cancelled.');
  error.name = 'AbortError';
  return error;
}

function thinkingPartConstructor(): ThinkingPartConstructor | undefined {
  try {
    return (vscode as unknown as { LanguageModelThinkingPart?: ThinkingPartConstructor }).LanguageModelThinkingPart;
  } catch {
    return undefined;
  }
}

export function supportsLanguageModelThinkingPart(): boolean {
  return typeof thinkingPartConstructor() === 'function';
}

export function createLanguageModelThinkingPart(
  value: string,
  id?: string,
): vscode.LanguageModelResponsePart | undefined {
  if (!value) return undefined;
  const Constructor = thinkingPartConstructor();
  if (typeof Constructor !== 'function') return undefined;
  try {
    return new Constructor(value, id);
  } catch {
    return undefined;
  }
}

export function thinkingDelta(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const record = message as Record<string, unknown>;
  if (record.type !== 'stream_event') return undefined;
  const event = record.event;
  if (!event || typeof event !== 'object') return undefined;
  const delta = (event as Record<string, unknown>).delta;
  if (!delta || typeof delta !== 'object') return undefined;
  const deltaRecord = delta as Record<string, unknown>;
  if (deltaRecord.type !== 'thinking_delta') return undefined;
  const value = typeof deltaRecord.thinking === 'string'
    ? deltaRecord.thinking
    : (typeof deltaRecord.text === 'string' ? deltaRecord.text : undefined);
  return value && value.length > 0 ? value : undefined;
}

export function reportThinkingDelta(
  progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  message: unknown,
  id?: string,
): ThinkingReportStatus | undefined {
  const delta = typeof message === 'string' ? message : thinkingDelta(message);
  if (!delta) return undefined;
  const part = createLanguageModelThinkingPart(delta, id);
  if (!part) return supportsLanguageModelThinkingPart() ? 'constructor_error' : 'unsupported';
  try {
    progress.report(part);
    return 'reported';
  } catch {
    return 'report_error';
  }
}

export function isNativeToolCallId(callId: unknown): callId is string {
  return typeof callId === 'string' && callId.startsWith(QODER_NATIVE_CALL_ID_PREFIX);
}

function nativeToolResultFromPart(part: vscode.LanguageModelToolResultPart): NativeToolResult {
  const rawContent: readonly unknown[] = Array.isArray(part.content)
    ? part.content
    : (typeof part.content === 'string' ? [new vscode.LanguageModelTextPart(part.content)] : []);
  const content: NativeToolContent[] = [];
  const texts: string[] = [];
  let isError = false;
  for (const raw of rawContent) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (record.isError === true || record.is_error === true) {
      isError = true;
    }
    const image = imageDataFromUnknown(raw);
    if (image) {
      const data = typeof image.data === 'string'
        ? image.data
        : Buffer.from(image.data).toString('base64');
      content.push({ type: 'image', mimeType: image.mimeType, data });
      continue;
    }
    let text: string | undefined;
    if (raw instanceof vscode.LanguageModelTextPart) {
      text = raw.value;
    } else if (typeof record.value === 'string') {
      text = record.value;
    } else if (typeof record.text === 'string') {
      text = record.text;
    }
    if (text === undefined) {
      try {
        text = JSON.stringify(raw);
      } catch {
        text = String(raw);
      }
    }
    texts.push(text);
    content.push({ type: 'text', text });
  }
  const hasImage = content.some((item) => item.type === 'image');
  return {
    callId: part.callId,
    text: texts.join('\n'),
    isError,
    ...(hasImage ? { content } : {}),
  };
}

export function latestNativeToolResults(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): NativeToolResult[] {
  const last = messages.at(-1);
  if (!last || last.role !== vscode.LanguageModelChatMessageRole.User) return [];
  const results: NativeToolResult[] = [];
  const seen = new Set<string>();
  for (let index = last.content.length - 1; index >= 0; index -= 1) {
    const part = last.content[index];
    if (!(part instanceof vscode.LanguageModelToolResultPart)) continue;
    if (!isNativeToolCallId(part.callId) || seen.has(part.callId)) continue;
    seen.add(part.callId);
    results.push(nativeToolResultFromPart(part));
  }
  return results;
}

export function latestNativeToolResult(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): NativeToolResult | undefined {
  return latestNativeToolResults(messages)[0];
}

async function resolveCliPromptContent(input: QoderPromptInput): Promise<CliPromptContent> {
  if (typeof input === 'string') return input;
  for await (const message of input) {
    return message.message.content.map((block): CliPromptContentBlock => {
      if (block.type === 'image') {
        return {
          type: 'image',
          source: {
            type: 'base64',
            media_type: block.source.media_type,
            data: block.source.data,
          },
        };
      }
      return {
        type: 'text',
        text: typeof block.text === 'string' ? block.text : '',
      };
    });
  }
  return '';
}


export interface PickerModelConfiguration {
  readonly contextWindow?: number;
  readonly reasoningEffort?: ReasoningEffort;
}

export function readModelConfiguration(options: unknown): PickerModelConfiguration {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return {};
  }
  const modelConfiguration = (options as Record<string, unknown>).modelConfiguration;
  if (!modelConfiguration || typeof modelConfiguration !== 'object' || Array.isArray(modelConfiguration)) {
    return {};
  }
  const record = modelConfiguration as Record<string, unknown>;
  let contextWindow: number | undefined;
  for (const key of ['contextWindow', 'contextSize']) {
    const raw = record[key];
    const parsed = typeof raw === 'number'
      ? raw
      : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN);
    if (Number.isFinite(parsed)) {
      const floored = Math.floor(parsed);
      if (floored >= MIN_PICKER_CONTEXT_WINDOW && floored <= MAX_PICKER_CONTEXT_WINDOW) {
        contextWindow = floored;
        break;
      }
    }
  }
  const rawEffort = typeof record.reasoningEffort === 'string' ? record.reasoningEffort.trim() : '';
  const reasoningEffort = (REASONING_EFFORTS as readonly string[]).includes(rawEffort)
    ? rawEffort as ReasoningEffort
    : undefined;
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

export class QoderModelProvider implements vscode.Disposable {
  public readonly onDidChangeLanguageModelChatInformation: vscode.Event<void>;
  public readonly onDidChangeCredits: vscode.Event<void>;
  public readonly onDidChangeUsage: vscode.Event<void>;
  private readonly cli: QoderCliClient;
  private readonly now: () => number;
  private readonly modelsChanged = new vscode.EventEmitter<void>();
  private readonly creditsChanged = new vscode.EventEmitter<void>();
  private readonly usageChanged = new vscode.EventEmitter<void>();
  private readonly sessions = new Map<string, TrackedNativeSession>();
  private readonly activeSessions = new Set<CliSession>();
  private readonly warnedToolLimits = new Set<number>();
  private catalogCache?: CatalogCacheEntry;
  private catalogLoad?: Promise<QoderCatalogSnapshot>;
  private credits: QoderCreditsSnapshot = { turnCount: 0, totalCredits: 0 };
  private usageSnapshot?: UsageSnapshot;
  private usageCacheKey?: string;
  private usageCacheExpiresAt = 0;
  private configSubscription?: vscode.Disposable;
  private disposed = false;

  constructor(
    private readonly tokenStore: QoderTokenSource,
    private readonly diagnosticWriter: DiagnosticWriter = () => {},
    cliClient?: QoderCliClient,
    options: QoderModelProviderOptions = {},
  ) {
    this.cli = cliClient ?? new QoderCliClient({
      configuredPath: () => readConfig().cliPath,
    });
    this.now = options.now ?? (() => Date.now());
    this.onDidChangeLanguageModelChatInformation = this.modelsChanged.event;
    this.onDidChangeCredits = this.creditsChanged.event;
    this.onDidChangeUsage = this.usageChanged.event;
    const workspace = vscode.workspace as unknown as {
      onDidChangeConfiguration?: (listener: (event: { affectsConfiguration: (section: string) => boolean }) => void) => vscode.Disposable;
    };
    if (typeof workspace?.onDidChangeConfiguration === 'function') {
      try {
        this.configSubscription = workspace.onDidChangeConfiguration((event) => {
          if (event.affectsConfiguration('qoderBridge.modelOverrides')
            || event.affectsConfiguration('qoderBridge.maxNativeTools')) {
            this.notifyConfigurationChanged();
          } else if (event.affectsConfiguration('qoderBridge.cliPath')) {
            this.cli.clearCache();
            this.catalogCache = undefined;
            this.notifyConfigurationChanged();
          }
        });
      } catch {
        // Optional host event integration must not prevent provider creation.
      }
    }
  }

  public notifyConfigurationChanged(): void {
    if (this.disposed) return;
    try {
      this.modelsChanged.fire();
    } catch {
      // Model metadata refresh must not fail settings updates.
    }
  }

  public async provideLanguageModelChatInformation(
    _options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    if (this.disposed) return [];
    const config = readConfig();
    const snapshot = await this.getCatalogSnapshot({ allowNetwork: true });
    return snapshot.models.map((descriptor) => descriptorToInformation(descriptor, {
      maxTools: config.maxNativeTools,
      selection: config.modelOverrides[descriptor.id] ?? {},
    }));
  }

  public async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    if (this.disposed) throw new Error('Qoder Bridge provider has been disposed.');
    const config = readConfig();
    const diagnostics = this.createDiagnostics(config);
    if (token?.isCancellationRequested) throw cancellationError();

    const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspacePath) {
      throw new Error('Open a folder or workspace before sending a request to Qoder.');
    }
    if (vscode.workspace.isTrusted === false) {
      throw new Error('Trust this workspace before sending a request to Qoder.');
    }
    const supportsImages = model.capabilities?.imageInput !== false;
    if (!supportsImages && hasImageInput(messages)) {
      throw new Error('The selected Qoder model does not support image input.');
    }

    const modelId = typeof model?.id === 'string' && model.id.trim() ? model.id.trim() : 'Auto';
    const descriptor = this.resolveDescriptor(modelId);
    const override = config.modelOverrides[modelId] ?? {};
    const pickerConfig = readModelConfiguration(options);
    const modelSelection: ModelSelectionOptions = {
      contextWindow: pickerConfig.contextWindow ?? override.contextWindow,
      contextWindowPolicy: pickerConfig.contextWindow !== undefined
        ? undefined
        : override.contextWindowPolicy ?? 'maximum',
      reasoningEffort: pickerConfig.reasoningEffort ?? override.reasoningEffort,
    };
    const query = buildModelQueryOptions(descriptor, modelSelection);
    const contextArg = query.extraArgs['context-window'];
    const reasoningEffort = query.extraArgs['reasoning-effort'];
    const modelOptions: CliModelOptions = {
      thinking: reasoningEffort === 'off' ? 'disabled' : 'adaptive',
      reasoningEffort,
      contextWindow: contextArg && Number.isFinite(Number(contextArg)) ? Number(contextArg) : undefined,
    };

    const pat = await this.safeGetPat();
    if (token?.isCancellationRequested) throw cancellationError();
    let cliPath: string;
    try {
      cliPath = this.cli.resolveCliPath();
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    if (!pat) {
      try {
        const status = await this.cli.status({ authKey: 'local' });
        if (!status.loggedIn) {
          throw new Error(
            'qodercli is not logged in. Run "qodercli login" in a terminal, or set an optional '
            + 'Personal Access Token with the "Qoder: Set Personal Access Token" command.',
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('qodercli is not logged in')) throw error;
        throw new Error(`Unable to verify qodercli login status: ${message}`);
      }
    }
    let probe: CliProbeInfo;
    try {
      probe = await this.cli.probe();
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    if (token?.isCancellationRequested) throw cancellationError();

    const hostTools = Array.isArray(options?.tools) ? options.tools : [];
    let selection: NativeToolSelectionReport | undefined;
    if (config.nativeToolLoop && hostTools.length > 0) {
      selection = selectNativeToolsWithReport(
        hostTools.map((tool) => ({
          name: typeof tool.name === 'string' ? tool.name : '',
          description: typeof tool.description === 'string' ? tool.description : '',
          inputSchema: tool.inputSchema as object | undefined,
        })),
        config.maxNativeTools,
      );
      this.reportToolLimit(selection, diagnostics);
    }

    const nativeResult = latestNativeToolResult(messages);
    if (config.nativeToolLoop && nativeResult && isNativeToolCallId(nativeResult.callId)) {
      this.pruneSessions();
      const tracked = this.sessions.get(nativeResult.callId);
      if (tracked) {
        this.sessions.delete(nativeResult.callId);
        this.activeSessions.delete(tracked.session);
        if (tracked.session.isUsable() && tracked.session.hasPendingCall(nativeResult.callId)) {
          diagnostics.event('tool_result_received', {
            sessionId: tracked.session.sessionId,
            callId: nativeResult.callId,
            tool: 'host',
            status: nativeResult.isError ? 'error' : 'ok',
            textLength: textLength(nativeResult.text),
          });
          await this.runSession({
            session: tracked.session,
            invoke: (sink) => tracked.session.continueWithToolResult(nativeResult, sink),
            progress,
            token,
            diagnostics,
            modelName: query.model,
          });
          return;
        }
        diagnostics.event('native_session_resume_skipped', {
          sessionId: tracked.session.sessionId,
          callId: nativeResult.callId,
          status: 'fallback',
        });
        void tracked.session.close().catch(() => undefined);
      } else {
        diagnostics.event('native_session_missing', {
          callId: nativeResult.callId,
          status: 'fallback',
        });
      }
    }

    const inputTokens = effectiveInputTokens(descriptor, modelSelection);
    const promptInput = messagesToPrompt(messages, {
      maxPromptChars: Number.isFinite(inputTokens)
        ? Math.min(750_000, Math.max(DEFAULT_PROMPT_CHAR_BUDGET, Math.floor(inputTokens * 3)))
        : DEFAULT_PROMPT_CHAR_BUDGET,
      includeHistoricalImages: supportsImages,
      maxInlineChars: config.maxInlineReferenceChars,
      workspacePath,
    });
    const prompt = await resolveCliPromptContent(promptInput);
    const nativeTools = selection?.selected ?? [];
    const session = new CliSession({
      cliPath,
      model: query.model,
      prompt,
      nativeTools,
      modelOptions,
      includePartialMessages: config.includePartialMessages,
      authToken: pat,
      env: process.env,
      nativeToolResultTimeoutMs: config.nativeToolResultTimeoutMs,
      idleTimeoutMs: config.sdkIdleTimeoutMs,
      onToolTimeout: (toolName, timeoutMs) => this.notifyToolTimeout(toolName, timeoutMs),
      onResult: (telemetry) => this.recordCredits(telemetry),
      onTerminated: (terminated) => this.forgetSession(terminated),
      diagnostics,
      capabilities: probe.capabilities,
    });
    diagnostics.event('request_started', {
      sessionId: session.sessionId,
      model: query.model,
      status: 'started',
      toolCount: nativeTools.length,
      timeoutMs: config.sdkIdleTimeoutMs,
    });
    await this.runSession({
      session,
      invoke: (sink) => session.start(sink),
      progress,
      token,
      diagnostics,
      modelName: query.model,
    });
  }

  public async provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Promise<number> {
    return estimateTokens(text);
  }

  public async refreshModels(): Promise<boolean> {
    if (this.disposed) return false;
    this.cli.clearCache();
    this.catalogCache = undefined;
    const snapshot = await this.getCatalogSnapshot({ force: true, allowNetwork: true });
    try {
      this.modelsChanged.fire();
    } catch {
      // Model picker refresh must not fail the command.
    }
    return snapshot.loadedFromQoder;
  }

  public async getCatalogSnapshot(
    options: { force?: boolean; allowNetwork?: boolean } = {},
  ): Promise<QoderCatalogSnapshot> {
    const force = options.force === true;
    const allowNetwork = options.allowNetwork !== false;
    const config = readConfig();
    let cliPathKey: string;
    try {
      cliPathKey = this.cli.resolveCliPath();
    } catch {
      cliPathKey = `missing:${config.cliPath}`;
    }
    const pat = await this.safeGetPat();
    const key = `${cliPathKey}\0${authCacheKey(pat)}`;
    const now = this.now();
    if (!force && this.catalogCache && this.catalogCache.key === key && now < this.catalogCache.expiresAt) {
      return this.catalogCache.snapshot;
    }
    if (!allowNetwork) {
      if (this.catalogCache && this.catalogCache.key === key) {
        return this.catalogCache.snapshot;
      }
      return {
        models: fallbackModelDescriptors(),
        loadedFromQoder: false,
        refreshedAt: now,
      };
    }
    if (!force && this.catalogLoad) {
      return this.catalogLoad;
    }
    const load = this.loadCatalog(key, pat, force);
    this.catalogLoad = load;
    try {
      return await load;
    } finally {
      if (this.catalogLoad === load) this.catalogLoad = undefined;
    }
  }

  public async getCliStatus(force = false, options: { ignorePat?: boolean } = {}): Promise<CliStatus> {
    if (options.ignorePat) return this.cli.status({ force, ignorePat: true });
    const pat = await this.safeGetPat();
    return this.cli.status({ force, authKey: authCacheKey(pat), authToken: pat });
  }

  public getUsageSnapshot(): UsageSnapshot | undefined {
    return this.usageSnapshot;
  }

  public async refreshUsage(options: { force?: boolean } = {}): Promise<void> {
    await this.fetchUsageSnapshot(options);
  }

  public async fetchUsageSnapshot(options: { force?: boolean } = {}): Promise<UsageSnapshot | undefined> {
    if (this.disposed) return undefined;
    const cliWithUsage = this.cli as unknown as {
      getUsageInfo?: (request: { force?: boolean; authKey?: string; authToken?: string }) => Promise<unknown>;
    };
    if (typeof cliWithUsage.getUsageInfo !== 'function') {
      return undefined;
    }
    const config = readConfig();
    let cliPathKey: string;
    try {
      cliPathKey = this.cli.resolveCliPath();
    } catch {
      cliPathKey = `missing:${config.cliPath}`;
    }
    const pat = await this.safeGetPat();
    const key = `${cliPathKey}\0${authCacheKey(pat)}`;
    const now = this.now();
    if (!options.force && this.usageSnapshot && this.usageCacheKey === key && now < this.usageCacheExpiresAt) {
      return this.usageSnapshot;
    }
    try {
      const raw = await cliWithUsage.getUsageInfo({
        force: options.force === true,
        authKey: authCacheKey(pat),
        authToken: pat,
      });
      const snapshot = usageSnapshotFromInfo(raw);
      if (!snapshot) return undefined;
      this.usageSnapshot = snapshot;
      this.usageCacheKey = key;
      this.usageCacheExpiresAt = this.now() + USAGE_TTL_MS;
      try {
        this.usageChanged.fire();
      } catch {
        // Usage indicator refresh must not fail usage fetching.
      }
      return snapshot;
    } catch (error) {
      this.createDiagnostics().event('usage_unavailable', {
        status: 'fallback',
        ...errorMetadata(error),
      });
      return undefined;
    }
  }

  public async getProbeInfo(force = false): Promise<CliProbeInfo> {
    return this.cli.probe({ force });
  }

  public getCreditsSnapshot(): QoderCreditsSnapshot {
    return { ...this.credits };
  }

  public getCreditSourceDescription(): string {
    return 'qodercli result.total_credits（本地会话遥测）';
  }

  public resetCredits(): void {
    const hadCredits = this.credits.turnCount !== 0
      || this.credits.totalCredits !== 0
      || this.credits.lastCredits !== undefined;
    const hadUsage = this.usageSnapshot !== undefined;
    this.credits = { turnCount: 0, totalCredits: 0 };
    this.usageSnapshot = undefined;
    this.usageCacheKey = undefined;
    this.usageCacheExpiresAt = 0;
    if (hadCredits) {
      try {
        this.creditsChanged.fire();
      } catch {
        // Status bar refresh must not fail account changes.
      }
    }
    if (hadUsage) {
      try {
        this.usageChanged.fire();
      } catch {
        // Status bar refresh must not fail account changes.
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const live = new Set<CliSession>(this.activeSessions);
    for (const tracked of this.sessions.values()) live.add(tracked.session);
    this.sessions.clear();
    this.activeSessions.clear();
    for (const session of live) {
      void session.close().catch(() => undefined);
    }
    this.catalogCache = undefined;
    this.usageSnapshot = undefined;
    this.usageCacheKey = undefined;
    this.usageCacheExpiresAt = 0;
    this.configSubscription?.dispose();
    this.configSubscription = undefined;
    this.cli.clearCache();
    try {
      this.modelsChanged.dispose();
      this.creditsChanged.dispose();
      this.usageChanged.dispose();
    } catch {
      // Event emitter cleanup must not interrupt extension disposal.
    }
  }

  private async loadCatalog(
    key: string,
    pat: string | undefined,
    force: boolean,
  ): Promise<QoderCatalogSnapshot> {
    const diagnostics = this.createDiagnostics();
    const now = this.now();
    const cliWithCatalog = this.cli as unknown as {
      listModelCatalog?: (request: { force?: boolean; authKey?: string; authToken?: string }) => Promise<readonly unknown[]>;
    };
    let models: QoderModelDescriptor[] | undefined;
    if (typeof cliWithCatalog.listModelCatalog === 'function') {
      try {
        const entries = await cliWithCatalog.listModelCatalog({
          force,
          authKey: authCacheKey(pat),
          authToken: pat,
        });
        const parsed = descriptorsFromMetadata(entries);
        if (parsed.length > 0) {
          models = parsed;
        } else {
          diagnostics.event('model_catalog_sdk_fallback', { status: 'fallback' });
        }
      } catch (error) {
        diagnostics.event('model_catalog_sdk_fallback', {
          status: 'fallback',
          ...errorMetadata(error),
        });
      }
    }
    try {
      if (!models) {
        const names = await this.cli.listModels({ force, authKey: authCacheKey(pat), authToken: pat });
        models = descriptorsFromModelNames(names);
        if (models.length === 0) {
          throw new Error('qodercli listed no models.');
        }
      }
      const snapshot: QoderCatalogSnapshot = {
        models,
        loadedFromQoder: true,
        refreshedAt: now,
      };
      this.catalogCache = { key, snapshot, expiresAt: now + CATALOG_TTL_MS };
      return snapshot;
    } catch (error) {
      diagnostics.event('model_catalog_fallback', {
        status: 'fallback',
        ...errorMetadata(error),
      });
      const snapshot: QoderCatalogSnapshot = {
        models: fallbackModelDescriptors(),
        loadedFromQoder: false,
        refreshedAt: now,
      };
      this.catalogCache = { key, snapshot, expiresAt: now + FALLBACK_CATALOG_TTL_MS };
      return snapshot;
    }
  }

  private resolveDescriptor(modelId: string): QoderModelDescriptor {
    const cached = this.catalogCache?.snapshot.models.find((model) => model.id === modelId);
    if (cached) return cached;
    return modelDescriptorFromName(modelId)
      ?? fallbackModelDescriptors()[0];
  }

  private async runSession(params: {
    readonly session: CliSession;
    readonly invoke: (sink: CliStreamSink) => Promise<CliSessionBoundary>;
    readonly progress: vscode.Progress<vscode.LanguageModelResponsePart>;
    readonly token: vscode.CancellationToken;
    readonly diagnostics: BridgeDiagnostics;
    readonly modelName: string;
  }): Promise<void> {
    const { session, token, diagnostics } = params;
    this.activeSessions.add(session);
    const streamed = { text: '' };
    let thinkingStatus: ThinkingReportStatus | 'none' = 'none';
    let thinkingLength = 0;
    let partCount = 0;
    let reportedCount = 0;
    const sink: CliStreamSink = {
      onTextDelta: (text) => {
        if (!text) return;
        streamed.text += text;
        try {
          params.progress.report(new vscode.LanguageModelTextPart(text));
        } catch {
          // A host progress failure should not corrupt the CLI stream.
        }
      },
      onThinkingDelta: (text, id) => {
        const status = reportThinkingDelta(params.progress, text, id);
        if (!status) return;
        partCount++;
        thinkingLength += text.length;
        if (status === 'reported') reportedCount++;
        if (thinkingStatus === 'none' || thinkingStatus === 'reported') thinkingStatus = status;
      },
    };
    let cancelled = false;
    const cancelSession = (): void => {
      cancelled = true;
      void session.cancel('Qoder request cancelled.').catch(() => undefined);
    };
    let cancellationSub: vscode.Disposable | undefined;
    if (typeof token?.onCancellationRequested === 'function') {
      cancellationSub = token.onCancellationRequested(cancelSession);
    }
    if (token?.isCancellationRequested) cancelSession();
    let keepAlive = false;
    try {
      const boundary = await params.invoke(sink);
      if (token?.isCancellationRequested || cancelled) throw cancellationError();
      if (boundary.kind === 'tool_call') {
        try {
          params.progress.report(new vscode.LanguageModelToolCallPart(
            boundary.invocation.callId,
            boundary.invocation.name,
            boundary.invocation.input,
          ));
        } catch (error) {
          throw new Error(
            `Failed to send tool call to VS Code: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        keepAlive = true;
        this.storeSession(boundary.invocation.callId, session);
        diagnostics.event('tool_call_forwarded', {
          sessionId: session.sessionId,
          callId: boundary.invocation.callId,
          tool: boundary.invocation.name,
          status: 'reported',
        });
        return;
      }
      if (streamed.text.length === 0 && boundary.text.length > 0) {
        params.progress.report(new vscode.LanguageModelTextPart(boundary.text));
      }
      diagnostics.event('request_completed', {
        sessionId: session.sessionId,
        model: params.modelName,
        status: 'completed',
      });
    } catch (error) {
      if (token?.isCancellationRequested || cancelled || isAbortError(error)) {
        void session.close().catch(() => undefined);
        throw cancellationError();
      }
      diagnostics.event('request_failed', {
        sessionId: session.sessionId,
        model: params.modelName,
        status: 'error',
        ...errorMetadata(error),
      });
      throw error;
    } finally {
      diagnostics.event('thinking_summary', {
        sessionId: session.sessionId,
        ...session.thinkingStats,
        partCount,
        textLength: thinkingLength,
        reportedCount,
        status: thinkingStatus,
      });
      cancellationSub?.dispose();
      if (!keepAlive) {
        this.activeSessions.delete(session);
        if (cancelled || token?.isCancellationRequested) {
          void session.close().catch(() => undefined);
        } else {
          await session.close().catch(() => undefined);
        }
      }
    }
  }

  private storeSession(callId: string, session: CliSession): void {
    this.pruneSessions();
    this.sessions.set(callId, { callId, session, storedAt: this.now() });
    while (this.sessions.size > MAX_NATIVE_SESSIONS) {
      let oldest: TrackedNativeSession | undefined;
      for (const tracked of this.sessions.values()) {
        if (!oldest || tracked.storedAt < oldest.storedAt) oldest = tracked;
      }
      if (!oldest) break;
      this.sessions.delete(oldest.callId);
      this.activeSessions.delete(oldest.session);
      void oldest.session.close().catch(() => undefined);
    }
  }

  private forgetSession(session: CliSession): void {
    this.activeSessions.delete(session);
    for (const [callId, tracked] of [...this.sessions]) {
      if (tracked.session === session) this.sessions.delete(callId);
    }
  }

  private pruneSessions(): void {
    const now = this.now();
    for (const [callId, tracked] of [...this.sessions]) {
      if (now - tracked.storedAt > SESSION_TTL_MS || !tracked.session.isUsable()) {
        this.sessions.delete(callId);
        this.activeSessions.delete(tracked.session);
        void tracked.session.close().catch(() => undefined);
      }
    }
  }

  private reportToolLimit(report: NativeToolSelectionReport, diagnostics: BridgeDiagnostics): void {
    if (report.droppedCount <= 0) return;
    if (this.warnedToolLimits.has(report.limit)) return;
    this.warnedToolLimits.add(report.limit);
    diagnostics.event('native_tools_truncated', {
      status: 'warning',
      toolCount: report.totalCount,
      selectedCount: report.selected.length,
      maxNativeTools: report.limit,
      coreDropped: report.coreDropped,
    });
    try {
      const window = vscode.window as unknown as {
        showWarningMessage?: (message: string) => unknown;
      };
      if (typeof window?.showWarningMessage === 'function') {
        void window.showWarningMessage(
          `Qoder 仅向本轮请求暴露了 ${report.selected.length} / ${report.totalCount} 个 VS Code 工具`
          + `（qoderBridge.maxNativeTools=${report.limit}）。其余 ${report.droppedCount} 个工具已截断；`
          + '如需更多工具可调高该设置。',
        );
      }
    } catch {
      // Warning UI failures must not block a request.
    }
  }

  private notifyToolTimeout(toolName: string, timeoutMs: number): void {
    try {
      const window = vscode.window as unknown as {
        showWarningMessage?: (message: string) => unknown;
      };
      if (typeof window?.showWarningMessage === 'function') {
        void window.showWarningMessage(
          `Qoder 未在 ${Math.ceil(timeoutMs / 1000)} 秒内收到 VS Code 工具“${toolName}”的结果，`
          + '已超时并取消本次请求。可在设置中增大 qoderBridge.nativeToolResultTimeoutMs。',
        );
      }
    } catch {
      // Warning UI failures must not block cleanup.
    }
  }

  private recordCredits(telemetry: CliResultTelemetry): void {
    const credits = telemetry.totalCredits;
    if (typeof credits !== 'number' || !Number.isFinite(credits)) return;
    this.credits = {
      turnCount: this.credits.turnCount + 1,
      totalCredits: this.credits.totalCredits + credits,
      lastCredits: credits,
      updatedAt: this.now(),
    };
    try {
      this.creditsChanged.fire();
    } catch {
      // Status bar refresh must not break a response.
    }
  }

  private async safeGetPat(): Promise<string | undefined> {
    try {
      const value = await this.tokenStore.get();
      return typeof value === 'string' && value.trim() ? value.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private createDiagnostics(config: BridgeConfig = readConfig()): BridgeDiagnostics {
    return new BridgeDiagnostics(config.debugLogging, this.diagnosticWriter);
  }
}

export type { DiagnosticFields };
