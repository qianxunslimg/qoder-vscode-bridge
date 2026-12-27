import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import {
  REASONING_EFFORTS,
  readConfig,
  type ModelOverride,
  type ModelOverrides,
  type ReasoningEffort,
} from './config.js';
import type { QoderModelProvider } from './provider.js';
import type { QoderModelInformation } from './modelInformation.js';
import {
  formatBillingLabel,
  formatTokenCount,
  isModelFree,
  maxReasoningEffort,
  type QoderModelDescriptor,
} from './modelCatalog.js';
import { TokenStore } from './tokenStore.js';
import type { UsageSnapshot } from './usagePresentation.js';
import type { QoderCreditsSnapshot } from './usageStatusBar.js';

const GITHUB_REPOSITORY_URL = 'https://github.com/qianxunslimg/qoder-vscode-bridge';
export const PROBE_TIMEOUT_MS = 15_000;

function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label}超时（${Math.max(1, Math.round(timeoutMs / 1000))}s），可重试`));
    }, timeoutMs);
    const unrefable = timer as unknown as { unref?: () => void } | undefined;
    if (typeof unrefable?.unref === 'function') unrefable.unref();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

type SettingKey =
  | 'includePartialMessages'
  | 'nativeToolLoop'
  | 'nativeToolResultTimeoutMs'
  | 'sdkIdleTimeoutMs'
  | 'debugLogging'
  | 'maxNativeTools'
  | 'maxInlineReferenceChars';

interface ControlCenterMessage {
  readonly type?: unknown;
  readonly key?: unknown;
  readonly modelId?: unknown;
  readonly value?: unknown;
}

interface AccountSnapshot {
  readonly cliPath?: string;
  readonly cliVersion?: string;
  readonly probeError?: string;
  readonly loggedIn?: boolean;
  readonly authSource?: string;
  readonly accountType?: string;
  readonly loginMethod?: string;
  readonly userType?: string;
  readonly emailMasked?: string;
  readonly statusError?: string;
}

interface ControlCenterState {
  readonly extensionVersion: string;
  readonly patConfigured: boolean;
  readonly workspace: string | undefined;
  readonly account: AccountSnapshot;
  readonly loadedFromQoder: boolean;
  readonly catalogStatus: 'idle' | 'loading' | 'loaded' | 'error';
  readonly catalogMessage?: string;
  readonly refreshedAt: number;
  readonly models: readonly ModelSnapshot[];
  readonly config: {
    readonly modelOverrides: ModelOverrides;
    readonly includePartialMessages: boolean;
    readonly nativeToolLoop: boolean;
    readonly nativeToolResultTimeoutMs: number;
    readonly sdkIdleTimeoutMs: number;
    readonly debugLogging: boolean;
    readonly maxNativeTools: number;
    readonly maxInlineReferenceChars: number;
  };
  readonly usageStatus: 'not-loaded' | 'loading' | 'loaded' | 'unavailable' | 'error';
  readonly usageMessage?: string;
  readonly usageUpdatedAt?: number;
  readonly usage?: UsageSnapshot;
  readonly sessionCredits: QoderCreditsSnapshot;
}

interface ModelSnapshot {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly detail?: string;
  readonly tooltip?: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxContextWindow?: number;
  readonly defaultContextWindow?: number;
  readonly availableContextWindows?: readonly number[];
  readonly imageInput: boolean;
  readonly isDefault?: boolean;
  readonly isFree?: boolean;
  readonly isReasoning?: boolean;
  readonly efforts?: readonly string[];
  readonly defaultEffort?: string;
  readonly supportsDisabled?: boolean;
  readonly priceFactor?: number;
  readonly billingLabel?: string;
  readonly tags?: readonly string[];
  readonly override?: ModelOverride;
}

interface ControlCenterOptions {
  readonly showLog?: () => void;
}

export function maskEmail(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) {
    return trimmed.length > 2 ? `${trimmed.slice(0, 2)}***` : '***';
  }
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***${domain}`;
}

function sanitizeMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (match) => maskEmail(match) ?? '[redacted]')
    .replace(/\b(Bearer\s+)\S+/gi, '$1[redacted]')
    .slice(0, 300);
}

function packageVersion(): string {
  try {
    const extensions = (vscode as unknown as {
      extensions?: { getExtension?: (id: string) => { packageJSON?: { version?: string } } | undefined };
    }).extensions;
    const extension = extensions?.getExtension?.('qianxunslimg.qoder-vscode-bridge');
    return extension?.packageJSON?.version ?? 'development';
  } catch {
    return 'development';
  }
}

type ModelLike = Partial<QoderModelDescriptor> &
  Partial<QoderModelInformation> & {
    readonly id: string;
    readonly name: string;
    readonly maxInputTokens: number;
    readonly maxOutputTokens: number;
    readonly imageInput?: boolean;
    readonly capabilities?: { readonly imageInput?: boolean };
  };

function modelSnapshot(
  model: ModelLike,
  override: ModelOverride | undefined,
): ModelSnapshot {
  const imageInput = typeof model.imageInput === 'boolean'
    ? model.imageInput
    : model.capabilities?.imageInput === true;
  const free = isModelFree(model);
  return {
    id: model.id,
    name: model.name,
    description: model.description,
    detail: model.detail,
    tooltip: model.tooltip,
    maxInputTokens: model.maxInputTokens,
    maxOutputTokens: model.maxOutputTokens,
    maxContextWindow: model.maxContextWindow,
    defaultContextWindow: model.defaultContextWindow,
    availableContextWindows: model.availableContextWindows,
    imageInput,
    isDefault: model.isDefault,
    isFree: free,
    isReasoning: model.isReasoning,
    efforts: model.efforts,
    defaultEffort: model.defaultEffort,
    supportsDisabled: model.supportsDisabled,
    priceFactor: model.priceFactor,
    billingLabel: formatBillingLabel(model),
    tags: model.tags,
    override,
  };
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return character;
    }
  });
}

function nonce(): string {
  return randomBytes(16).toString('base64');
}

export class QoderControlCenter implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private latestState: ControlCenterState | undefined;
  private usageRequestId = 0;
  private catalogRequestId = 0;
  private catalogStatus: ControlCenterState['catalogStatus'] = 'idle';
  private catalogMessage: string | undefined;
  private settingUpdates: Promise<void> = Promise.resolve();
  private lastAccount: AccountSnapshot | undefined;
  private accountRequestId = 0;
  private accountRefresh: Promise<void> | undefined;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: QoderModelProvider,
    private readonly tokenStore: TokenStore,
    private readonly options: ControlCenterOptions = {},
  ) {}

  public open(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn?.One);
      void this.sendState(false);
      return;
    }

    const viewColumn = (vscode.ViewColumn as { One?: unknown } | undefined)?.One;
    this.panel = vscode.window.createWebviewPanel(
      'qoderControlCenter',
      'Qoder Control Center',
      viewColumn as vscode.ViewColumn,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      },
    );
    try {
      const extensionUri = this.context?.extensionUri;
      const uri = vscode.Uri as unknown as { joinPath?: (...parts: unknown[]) => vscode.Uri } | undefined;
      if (extensionUri && typeof uri?.joinPath === 'function') {
        this.panel.iconPath = {
          light: uri.joinPath(extensionUri, 'media', 'bridge-light.svg'),
          dark: uri.joinPath(extensionUri, 'media', 'bridge-dark.svg'),
        };
      }
    } catch {
      // Panel icons are cosmetic; never block opening the Control Center.
    }
    this.panel.webview.html = this.html(this.panel.webview);
    const subscriptions = Array.isArray((this.context as { subscriptions?: unknown })?.subscriptions)
      ? this.context.subscriptions
      : undefined;
    const disposed = this.panel.onDidDispose(() => {
      this.usageRequestId += 1;
      this.catalogRequestId += 1;
      this.catalogStatus = 'idle';
      this.catalogMessage = undefined;
      this.panel = undefined;
      this.latestState = undefined;
    }, undefined, subscriptions);
    if (disposed && !subscriptions) {
      // Some test doubles return a disposable instead of accepting a list.
    }
    const messageSub = this.panel.webview.onDidReceiveMessage(
      (message: unknown) => { void this.handleMessage(message); },
      undefined,
      subscriptions,
    );
    if (messageSub && !subscriptions) {
      // Keep the returned disposable alive via the panel lifecycle.
    }
    void this.sendState(false);
  }

  public dispose(): void {
    this.usageRequestId += 1;
    this.catalogRequestId += 1;
    this.accountRequestId += 1;
    this.lastAccount = undefined;
    this.accountRefresh = undefined;
    this.panel?.dispose();
    this.panel = undefined;
    this.latestState = undefined;
  }

  public async showLoginStatus(): Promise<void> {
    this.open();
  }

  public showLog(): void {
    try {
      this.options.showLog?.();
    } catch {
      // Log command failure should not crash the extension.
    }
  }

  public accountChanged(): void {
    this.usageRequestId += 1;
    this.catalogRequestId += 1;
    this.accountRequestId += 1;
    this.lastAccount = undefined;
    this.accountRefresh = undefined;
    this.catalogStatus = 'idle';
    this.catalogMessage = undefined;
    if (!this.panel) {
      this.latestState = undefined;
      return;
    }
    const previous = this.latestState;
    if (previous) {
      void this.postState({
        ...previous,
        patConfigured: false,
        account: {},
        loadedFromQoder: false,
        catalogStatus: 'loading',
        catalogMessage: undefined,
        models: [],
        usageStatus: 'loading',
        usageMessage: '正在读取 Qoder 状态…',
        usageUpdatedAt: undefined,
        usage: undefined,
        sessionCredits: this.creditsSnapshot(),
      }).catch(() => undefined);
    }
    void this.sendState(false)
      .then(() => this.sendStateWithUsage({ refreshCatalog: true, forceUsage: false }))
      .catch(() => undefined);
  }

  public settingsChanged(): void {
    if (!this.panel) return;
    void this.sendState(false).catch(() => undefined);
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return;
    }
    const message = raw as ControlCenterMessage;
    const type = stringValue(message.type);
    switch (type) {
      case 'ready':
      case 'retryState':
        await this.sendState(false);
        void this.sendStateWithUsage({ refreshCatalog: true, forceUsage: false });
        return;
      case 'refreshModels':
        await this.refreshCatalog(true);
        return;
      case 'refreshUsage':
        void this.sendStateWithUsage({ refreshCatalog: false, forceUsage: true });
        return;
      case 'setPat':
        this.usageRequestId += 1;
        this.catalogRequestId += 1;
        this.accountRequestId += 1;
        this.lastAccount = undefined;
        this.accountRefresh = undefined;
        this.catalogStatus = 'idle';
        this.catalogMessage = undefined;
        await vscode.commands.executeCommand('qoderBridge.setPat');
        this.latestState = undefined;
        await this.sendState(false);
        void this.sendStateWithUsage({ refreshCatalog: true, forceUsage: true });
        return;
      case 'clearPat':
        this.usageRequestId += 1;
        this.catalogRequestId += 1;
        this.accountRequestId += 1;
        this.lastAccount = undefined;
        this.accountRefresh = undefined;
        this.catalogStatus = 'idle';
        this.catalogMessage = undefined;
        await vscode.commands.executeCommand('qoderBridge.clearPat');
        this.latestState = undefined;
        await this.sendState(false);
        return;
      case 'openSettings':
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          'qoderBridge',
        );
        return;
      case 'openRepository':
        try {
          await vscode.env.openExternal(vscode.Uri.parse(GITHUB_REPOSITORY_URL));
        } catch {
          // External browser failures should stay inside the host.
        }
        return;
      case 'setSetting': {
        const key = stringValue(message.key);
        if (!key) return;
        await this.saveSetting(() => this.updateSetting(key, message.value));
        return;
      }
      case 'setModelSetting': {
        const modelId = stringValue(message.modelId);
        const key = stringValue(message.key);
        if (!modelId || !key) return;
        await this.saveSetting(() => this.updateModelSetting(
          modelId,
          key,
          message.value,
        ));
        return;
      }
      case 'resetModel': {
        const modelId = stringValue(message.modelId);
        if (!modelId) return;
        await this.saveSetting(() => this.resetModelOverride(modelId));
        return;
      }
      default:
        return;
    }
  }

  private async saveSetting(update: () => Promise<void>): Promise<void> {
    const pending = this.settingUpdates.then(update);
    this.settingUpdates = pending.catch(() => undefined);
    try {
      await pending;
      await this.sendState(false);
      await this.panel?.webview.postMessage({ type: 'saved' });
    } catch (error) {
      await this.panel?.webview.postMessage({
        type: 'error',
        message: `保存失败：${sanitizeMessage(error)}`,
      });
    }
  }

  private async updateSetting(
    key: string | undefined,
    value: unknown,
  ): Promise<void> {
    const allowed: readonly SettingKey[] = [
      'includePartialMessages',
      'nativeToolLoop',
      'nativeToolResultTimeoutMs',
      'sdkIdleTimeoutMs',
      'debugLogging',
      'maxNativeTools',
      'maxInlineReferenceChars',
    ];
    if (!key || !allowed.includes(key as SettingKey)) {
      return;
    }
    const normalized = this.normalizeSetting(key as SettingKey, value);
    if (normalized === undefined) {
      return;
    }
    await vscode.workspace.getConfiguration('qoderBridge').update(
      key,
      normalized,
      vscode.ConfigurationTarget.Global,
    );
    this.notifyProviderChanged();
  }

  private normalizeSetting(key: SettingKey, value: unknown): unknown {
    switch (key) {
      case 'includePartialMessages':
      case 'nativeToolLoop':
      case 'debugLogging':
        return booleanValue(value);
      case 'nativeToolResultTimeoutMs': {
        const number = numberValue(value);
        return number === undefined
          ? undefined
          : Math.max(5_000, Math.min(1_800_000, Math.round(number)));
      }
      case 'sdkIdleTimeoutMs': {
        const number = numberValue(value);
        return number === undefined
          ? undefined
          : Math.max(30_000, Math.min(1_800_000, Math.round(number)));
      }
      case 'maxNativeTools': {
        const number = numberValue(value);
        return number === undefined
          ? undefined
          : Math.max(8, Math.min(128, Math.round(number)));
      }
      case 'maxInlineReferenceChars': {
        const number = numberValue(value);
        return number === undefined
          ? undefined
          : Math.max(0, Math.min(100_000, Math.round(number)));
      }
      default:
        return undefined;
    }
  }

  private async updateModelSetting(
    modelId: string | undefined,
    key: string | undefined,
    value: unknown,
  ): Promise<void> {
    if (!modelId || !key || !['contextWindow', 'reasoningEffort'].includes(key)) {
      return;
    }
    const config = readConfig();
    const overrides: Record<string, ModelOverride> = {
      ...config.modelOverrides,
    };
    const current = { ...(overrides[modelId] ?? {}) };
    if (
      value === '__model_default__' ||
      value === '' ||
      (key === 'reasoningEffort' && value === 'auto')
    ) {
      delete current[key as keyof ModelOverride];
    } else if (key === 'contextWindow') {
      const contextWindow = numberValue(
        typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value,
      );
      if (contextWindow === undefined || contextWindow <= 0) {
        return;
      }
      const normalizedContextWindow = Math.floor(contextWindow);
      if (!await this.isAllowedContextWindow(modelId, normalizedContextWindow)) {
        return;
      }
      current.contextWindow = normalizedContextWindow;
    } else {
      const effort = String(value);
      if (!(REASONING_EFFORTS as readonly string[]).includes(effort)) {
        return;
      }
      current.reasoningEffort = effort as ReasoningEffort;
    }
    if (Object.keys(current).length === 0) {
      delete overrides[modelId];
    } else {
      overrides[modelId] = current;
    }
    await vscode.workspace.getConfiguration('qoderBridge').update(
      'modelOverrides',
      overrides,
      vscode.ConfigurationTarget.Global,
    );
    this.notifyProviderChanged();
  }

  private async resetModelOverride(modelId: string): Promise<void> {
    const config = readConfig();
    if (!config.modelOverrides[modelId]) {
      return;
    }
    const overrides: Record<string, ModelOverride> = { ...config.modelOverrides };
    delete overrides[modelId];
    await vscode.workspace.getConfiguration('qoderBridge').update(
      'modelOverrides',
      overrides,
      vscode.ConfigurationTarget.Global,
    );
    this.notifyProviderChanged();
  }

  private notifyProviderChanged(): void {
    const provider = this.provider as Partial<QoderModelProvider>;
    if (typeof provider.notifyConfigurationChanged === 'function') {
      try {
        provider.notifyConfigurationChanged();
      } catch {
        // Settings writes must not fail if the provider is already disposed.
      }
    }
  }

  private async isAllowedContextWindow(
    modelId: string,
    contextWindow: number,
  ): Promise<boolean> {
    const provider = this.provider as Partial<QoderModelProvider>;
    if (typeof provider.getCatalogSnapshot !== 'function') {
      return true;
    }
    try {
      const snapshot = await provider.getCatalogSnapshot({ allowNetwork: false });
      const model = snapshot?.models?.find((candidate) => candidate.id === modelId);
      if (!model) {
        return snapshot?.loadedFromQoder !== true;
      }
      const windows = model.availableContextWindows?.filter(
        (value) => typeof value === 'number'
          && Number.isFinite(value) && value > 0,
      );
      if (!windows || windows.length === 0) {
        return true;
      }
      return windows.includes(contextWindow);
    } catch {
      return true;
    }
  }

  private creditsSnapshot(): QoderCreditsSnapshot {
    const provider = this.provider as Partial<QoderModelProvider>;
    try {
      const snapshot = provider.getCreditsSnapshot?.();
      if (snapshot) return snapshot;
    } catch {
      // Fall through to the empty snapshot.
    }
    return { turnCount: 0, totalCredits: 0 };
  }

  private async accountSnapshot(): Promise<AccountSnapshot> {
    const provider = this.provider as Partial<QoderModelProvider>;
    const account: {
      cliPath?: string;
      cliVersion?: string;
      probeError?: string;
      loggedIn?: boolean;
      authSource?: string;
      accountType?: string;
      loginMethod?: string;
      userType?: string;
      emailMasked?: string;
      statusError?: string;
    } = {};
    const probePromise = typeof provider.getProbeInfo === 'function'
      ? withTimeout(
          Promise.resolve().then(() => provider.getProbeInfo!(false)),
          'qodercli 探测',
        )
      : Promise.resolve(undefined);
    const statusPromise = typeof provider.getCliStatus === 'function'
      ? withTimeout(
          Promise.resolve().then(() => provider.getCliStatus!(false)),
          'qodercli status ',
        )
      : Promise.resolve(undefined);
    const [probe, status] = await Promise.allSettled([probePromise, statusPromise]);
    if (probe.status === 'fulfilled' && probe.value) {
      account.cliPath = probe.value.cliPath;
      account.cliVersion = probe.value.version;
    } else if (probe.status === 'rejected') {
      account.probeError = sanitizeMessage(probe.reason);
    }
    if (status.status === 'fulfilled' && status.value) {
      account.loggedIn = status.value.loggedIn === true;
      if (status.value.version) account.cliVersion = account.cliVersion ?? status.value.version;
      if (status.value.authSource) account.authSource = status.value.authSource;
      if (status.value.accountType) account.accountType = status.value.accountType;
      if (status.value.loginMethod) account.loginMethod = status.value.loginMethod;
      if (status.value.userType) account.userType = status.value.userType;
      account.emailMasked = maskEmail(status.value.email);
    } else if (status.status === 'rejected') {
      account.statusError = sanitizeMessage(status.reason);
    }
    return account;
  }

  private async state(
    allowNetwork = true,
    account: AccountSnapshot = this.lastAccount ?? {},
  ): Promise<ControlCenterState> {
    const provider = this.provider as Partial<QoderModelProvider>;
    const catalogPromise = provider.getCatalogSnapshot
      ? withTimeout(
          Promise.resolve().then(() => provider.getCatalogSnapshot!({ force: false, allowNetwork })),
          '模型目录读取',
        )
      : Promise.resolve({ models: [], loadedFromQoder: false, refreshedAt: Date.now() });
    const [snapshot, pat] = await Promise.all([
      catalogPromise,
      this.tokenStore.get().catch(() => undefined),
    ]);
    const config = readConfig();
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return {
      extensionVersion: packageVersion(),
      patConfigured: Boolean(pat && String(pat).trim()),
      workspace,
      account,
      loadedFromQoder: snapshot.loadedFromQoder,
      catalogStatus: this.catalogStatus,
      catalogMessage: this.catalogMessage,
      refreshedAt: snapshot.refreshedAt,
      models: snapshot.models.map((model) => modelSnapshot(model as ModelLike, config.modelOverrides[model.id])),
      config: {
        modelOverrides: config.modelOverrides,
        includePartialMessages: config.includePartialMessages,
        nativeToolLoop: config.nativeToolLoop,
        nativeToolResultTimeoutMs: config.nativeToolResultTimeoutMs,
        sdkIdleTimeoutMs: config.sdkIdleTimeoutMs,
        debugLogging: config.debugLogging,
        maxNativeTools: config.maxNativeTools,
        maxInlineReferenceChars: config.maxInlineReferenceChars,
      },
      usageStatus: 'not-loaded',
      sessionCredits: this.creditsSnapshot(),
    };
  }

  private async postState(state: ControlCenterState): Promise<void> {
    if (!this.panel) {
      return;
    }
    this.latestState = state;
    await this.panel.webview.postMessage({ type: 'state', state });
  }

  private async sendState(allowNetwork = false): Promise<void> {
    if (!this.panel) {
      return;
    }
    const requestId = this.catalogRequestId;
    try {
      const next = await this.state(allowNetwork);
      if (requestId !== this.catalogRequestId || !this.panel) return;
      const previous = this.latestState;
      await this.postState({
        ...next,
        usageStatus: previous?.usageStatus ?? next.usageStatus,
        usageMessage: previous?.usageMessage,
        usageUpdatedAt: previous?.usageUpdatedAt,
        usage: previous?.usage,
      });
    } catch (error) {
      if (requestId !== this.catalogRequestId || !this.panel) return;
      await this.panel.webview.postMessage({
        type: 'error',
        message: sanitizeMessage(error),
      });
      return;
    }
    if (this.panel) void this.refreshAccount();
  }

  private refreshAccount(): Promise<void> {
    if (!this.panel) {
      return Promise.resolve();
    }
    if (this.accountRefresh) {
      return this.accountRefresh;
    }
    const accountRequestId = this.accountRequestId;
    let task: Promise<void>;
    task = (async () => {
      let account: AccountSnapshot;
      try {
        account = await this.accountSnapshot();
      } catch {
        return;
      }
      if (accountRequestId !== this.accountRequestId || !this.panel) return;
      this.lastAccount = account;
      try {
        const next = await this.state(false, account);
        if (accountRequestId !== this.accountRequestId || !this.panel) return;
        const previous = this.latestState;
        await this.postState({
          ...next,
          catalogStatus: this.catalogStatus,
          catalogMessage: this.catalogMessage,
          usageStatus: previous?.usageStatus ?? next.usageStatus,
          usageMessage: previous?.usageMessage,
          usageUpdatedAt: previous?.usageUpdatedAt,
          usage: previous?.usage,
        });
      } catch (error) {
        if (accountRequestId !== this.accountRequestId || !this.panel) return;
        await this.panel.webview.postMessage({
          type: 'error',
          message: sanitizeMessage(error),
        });
      }
    })().catch(() => undefined).finally(() => {
      if (this.accountRefresh === task) this.accountRefresh = undefined;
    });
    this.accountRefresh = task;
    return task;
  }

  private async refreshCatalog(force: boolean): Promise<void> {
    if (!this.panel || this.catalogStatus === 'loading') return;
    const requestId = ++this.catalogRequestId;
    this.catalogStatus = 'loading';
    this.catalogMessage = undefined;
    if (this.latestState) {
      await this.postState({ ...this.latestState, catalogStatus: 'loading', catalogMessage: undefined });
    }
    try {
      if (force) {
        await withTimeout(
          Promise.resolve().then(() => this.provider.refreshModels()),
          '模型目录刷新',
        );
      }
      const next = await this.state(!force);
      if (!this.panel || requestId !== this.catalogRequestId) return;
      this.catalogStatus = next.loadedFromQoder ? 'loaded' : 'error';
      const canAuth = next.patConfigured || next.account.loggedIn === true;
      this.catalogMessage = next.loadedFromQoder
        ? '目录已更新'
        : !canAuth ? '未登录：请运行 qodercli login 或配置 PAT'
          : next.account.statusError || next.account.probeError
            ? 'qodercli 连接失败，当前显示备用模型，可重试'
            : '目录读取失败，当前显示备用模型，可重试';
      const previous = this.latestState;
      await this.postState({
        ...next,
        catalogStatus: this.catalogStatus,
        catalogMessage: this.catalogMessage,
        usageStatus: previous?.usageStatus ?? next.usageStatus,
        usageMessage: previous?.usageMessage,
        usageUpdatedAt: previous?.usageUpdatedAt,
        usage: previous?.usage,
      });
    } catch (error) {
      if (!this.panel || requestId !== this.catalogRequestId) return;
      this.catalogStatus = 'error';
      this.catalogMessage = sanitizeMessage(error);
      await this.sendState(false);
    }
  }

  private async sendStateWithUsage(options: {
    readonly refreshCatalog: boolean;
    readonly forceUsage: boolean;
  }): Promise<void> {
    if (!this.panel) {
      return;
    }

    const requestId = ++this.usageRequestId;
    const isCurrent = () => Boolean(this.panel) && requestId === this.usageRequestId;
    const current = this.latestState ?? await this.state(false);
    if (!isCurrent()) {
      return;
    }
    await this.postState({
      ...current,
      usageStatus: 'loading',
      usageMessage: '正在读取 Qoder 用量…',
      sessionCredits: this.creditsSnapshot(),
    });

    if (options.refreshCatalog) void this.refreshCatalog(false);

    const provider = this.provider as Partial<QoderModelProvider>;
    try {
      let usage: UsageSnapshot | undefined;
      if (typeof provider.fetchUsageSnapshot === 'function') {
        usage = await withTimeout(
          Promise.resolve().then(() => provider.fetchUsageSnapshot!({ force: options.forceUsage })),
          'Qoder 用量读取',
        );
      } else if (typeof provider.getUsageSnapshot === 'function') {
        usage = await provider.getUsageSnapshot();
      }
      if (!isCurrent()) {
        return;
      }
      await this.postState({
        ...(this.latestState ?? current),
        usageStatus: usage ? 'loaded' : 'unavailable',
        usageMessage: usage
          ? undefined
          : '暂未读取到 Qoder 配额明细（下方显示本地会话 credits 摘要）',
        usageUpdatedAt: usage ? Date.now() : current.usageUpdatedAt,
        usage: usage ?? current.usage,
        sessionCredits: this.creditsSnapshot(),
      });
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      await this.postState({
        ...(this.latestState ?? current),
        usageStatus: 'error',
        usageMessage: sanitizeMessage(error),
        usage: current.usage,
        usageUpdatedAt: current.usageUpdatedAt,
        sessionCredits: this.creditsSnapshot(),
      });
    }
  }

  public html(_webview?: unknown): string {
    const pageNonce = nonce();
    const csp = [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      `script-src 'nonce-${pageNonce}'`,
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Qoder Control Center</title>
  <style>
    :root { --bg: var(--vscode-editor-background, #1e1e1e); --panel: var(--vscode-sideBar-background, #252526); --panel-2: var(--vscode-input-background, #3c3c3c); --line: var(--vscode-widget-border, var(--vscode-panel-border, #454545)); --muted: var(--vscode-descriptionForeground, #a6a6a6); --text: var(--vscode-foreground, #cccccc); --accent: var(--vscode-focusBorder, #007fd4); --good: var(--vscode-testing-iconPassed, #4caf50); --warn: var(--vscode-editorWarning-foreground, #cca700); }
    * { box-sizing: border-box; }
    body { color-scheme: dark; margin: 0; padding: 16px 20px 28px; background: var(--bg); color: var(--text); font: 12px/1.45 var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif); }
    body.vscode-light, body.vscode-high-contrast-light { color-scheme: light; }
    body.vscode-high-contrast, body.vscode-high-contrast-light { --line: var(--vscode-contrastBorder, var(--text)); }
    .shell { max-width: 1500px; margin: 0 auto; }
    header { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 14px; }
    h1 { margin: 0 0 2px; font-size: 19px; letter-spacing: -0.02em; }
    h2 { margin: 0; font-size: 14px; }
    h3 { margin: 0 0 6px; font-size: 13px; }
    .subtitle, .muted { color: var(--muted); }
    .subtitle { font-size: 11px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
    button, select, input { color: var(--text); background: var(--panel-2); border: 1px solid var(--line); border-radius: 7px; padding: 5px 8px; font: inherit; }
    button { cursor: pointer; }
    button:hover { border-color: var(--accent); }
    button.primary { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); border-color: var(--vscode-contrastBorder, transparent); }
    button.primary:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
    button.danger { color: var(--vscode-errorForeground, #f48771); }
    button:disabled { cursor: wait; opacity: .7; }
    button.model-reset:disabled { cursor: default; opacity: .5; }
    button:focus-visible, input:focus-visible, select:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; }
    input[type=checkbox] { accent-color: var(--vscode-checkbox-selectBackground, var(--accent)); }
    select { min-width: 145px; }
    input[type=number] { width: 110px; }
    input[type=search] { width: 220px; }
    .status { display: inline-flex; align-items: center; gap: 7px; color: var(--muted); padding: 3px 9px; border: 1px solid var(--line); border-radius: 999px; font-size: 11px; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); display: inline-block; }
    .dot.good { background: var(--good); }
    .section { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
    .section { padding: 12px 14px; margin-bottom: 12px; }
    .section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
    .auth-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .auth-card { background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; overflow-wrap: anywhere; }
    .auth-card.active { border-color: var(--good); }
    .auth-title { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
    .auth-title h3, .auth-card p, .auth-card .catalog-state { margin: 0; }
    .auth-badge { padding: 2px 7px; border-radius: 999px; font-size: 10px; border: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
    .auth-badge.active { border-color: var(--good); color: var(--good); }
    .auth-badge.warn { border-color: var(--warn); color: var(--warn); }
    .auth-meta { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 3px 14px; margin: 0; font-size: 11px; }
    .auth-meta dt { color: var(--muted); }
    .auth-meta dd { margin: 0; }
    .auth-actions { margin-top: auto; padding-top: 8px; border-top: 1px solid var(--line); display: flex; gap: 8px; flex-wrap: wrap; }
    .model-count { color: var(--muted); font-size: 11px; font-weight: 400; margin-left: 6px; }
    .models { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 12px; align-items: start; }
    .model { align-self: start; padding: 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); transition: border-color .16s ease; }
    .model:hover { border-color: var(--accent); }
    .model-title { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
    .model-heading { display: flex; align-items: baseline; gap: 9px; min-width: 0; flex-wrap: wrap; }
    .model-name { font-size: 16px; line-height: 1.2; font-weight: 650; letter-spacing: -0.01em; }
    .model-id { color: var(--muted); font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
    .model-meta { display: flex; flex-wrap: wrap; gap: 5px 14px; margin-top: 11px; padding-top: 10px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; }
    .model-meta span { white-space: nowrap; }
    .model-meta strong { color: var(--text); font-weight: 600; }
    .model-controls { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 9px; margin-top: 12px; padding-top: 11px; border-top: 1px solid var(--line); }
    .model-controls.single { grid-template-columns: minmax(0, 1fr); }
    .model-control { display: grid; gap: 5px; color: var(--muted); font-size: 10px; }
    .model-control > span { letter-spacing: .01em; }
    .model-control select { width: 100%; min-width: 0; min-height: 30px; padding: 5px 8px; color: var(--text); }
    .model-control select:disabled { opacity: .7; cursor: not-allowed; }
    .model-footer { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 10px; color: var(--muted); font-size: 10px; }
    .model-footer-actions { display: inline-flex; align-items: center; gap: 8px; }
    .model-reset { padding: 3px 7px; font-size: 10px; }
    .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 9px 16px; }
    .settings-panel { padding: 0; }
    .settings-summary { display: flex; align-items: center; gap: 8px; padding: 11px 14px; cursor: pointer; list-style: none; user-select: none; border-radius: 10px; }
    .settings-summary::-webkit-details-marker { display: none; }
    .settings-summary:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
    .settings-chevron { display: inline-block; color: var(--muted); font-size: 10px; transition: transform .15s ease; }
    .settings-panel[open] .settings-chevron { transform: rotate(90deg); }
    .settings-panel[open] .settings-summary { border-bottom: 1px solid var(--line); border-radius: 10px 10px 0 0; margin-bottom: 10px; }
    .settings-summary-title { font-size: 14px; font-weight: 650; }
    .settings-summary-subtitle { font-size: 11px; }
    .settings-summary button { margin-left: auto; }
    .settings-body { padding: 0 14px 12px; }
    .setting-row { display: inline-flex; align-items: center; gap: 7px; }
    .setting-number { display: inline-flex; align-items: center; justify-content: space-between; gap: 8px; }
    .empty { padding: 16px; text-align: center; color: var(--muted); border: 1px dashed var(--line); border-radius: 8px; }
    .notice { padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--text); margin-bottom: 10px; }
    .notice.warn { border-color: var(--warn); }
    #feedback { font-size: 11px; }
    .catalog-state { color: var(--muted); margin-bottom: 8px; font-size: 11px; }
    .catalog-state.warn { color: var(--warn); }
    .usage-layout { display: grid; gap: 7px; }
    .usage-topline { display: flex; align-items: baseline; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
    .usage-label { color: var(--muted); font-size: 11px; }
    .usage-stats, .usage-meta { display: flex; align-items: center; justify-content: flex-end; gap: 14px; flex-wrap: wrap; }
    .usage-stats strong, .usage-meta strong { color: var(--good); }
    .usage-progress { height: 7px; margin: 1px 0 2px; background: var(--line); border-radius: 99px; overflow: hidden; }
    .usage-progress span { display: block; height: 100%; background: var(--good); border-radius: inherit; }
    .usage-meta { color: var(--muted); font-size: 11px; }
    .usage-actions { display: inline-flex; align-items: center; gap: 8px; }
    .usage-state { color: var(--muted); font-size: 11px; }
    .usage-state.good { color: var(--good); }
    .usage-state.warn { color: var(--warn); }
    .usage-refresh[disabled] { cursor: wait; opacity: .75; }
    .usage-session { margin-top: 8px; padding-top: 7px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; }
    .usage-session strong { color: var(--text); }
    .spinner { width: 10px; height: 10px; display: inline-block; border: 2px solid var(--line); border-top-color: var(--accent); border-radius: 50%; animation: qoder-spin .8s linear infinite; vertical-align: -1px; }
    @keyframes qoder-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } .model { transition: none; } .settings-chevron { transition: none; } }
    .repo-link { padding: 0; border: 0; background: transparent; color: var(--vscode-textLink-foreground, #3794ff); font-size: 11px; }
    .repo-link:hover { color: var(--text); border: 0; }
    .usage-empty { color: var(--muted); }
    @media (max-width: 900px) { body { padding: 14px; } .usage-topline { align-items: flex-start; flex-direction: column; gap: 5px; } .usage-stats, .usage-meta { justify-content: flex-start; } }
    @media (max-width: 760px) { .models, .auth-grid { grid-template-columns: 1fr; } }
    @media (max-width: 620px) { header { align-items: flex-start; flex-direction: column; gap: 4px; } .section-head { flex-wrap: wrap; } .actions { justify-content: flex-start; } }
  </style>
</head>
<body>
  <main class="shell">
    <header>
      <div>
        <h1>Qoder 设置</h1>
        <div class="subtitle">本地 qodercli 桥接 · 原生 Copilot Chat 体验</div>
      </div>
      <button class="repo-link" data-action="openRepository">GitHub 仓库 ↗</button>
    </header>
    <div id="feedback" role="status" aria-live="polite" hidden></div>
    <div id="app"><div class="empty">正在读取 Qoder 状态…</div></div>
  </main>
  <script nonce="${pageNonce}">
    const vscode = acquireVsCodeApi();
    let currentState;
    let lastError = '';
    let query = '';
    let settingsOpen = false;
    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const feedback = (message, error = false) => {
      const element = document.getElementById('feedback');
      element.className = error ? 'notice warn' : 'notice';
      if (error && message) {
        element.innerHTML = escapeHtml(message) + ' <button type="button" data-action="retryState">重试</button>';
      } else {
        element.textContent = message;
      }
      element.hidden = !message;
    };
    const catalogButtons = (loading) => document.querySelectorAll('[data-action="refreshModels"]').forEach((button) => {
      button.disabled = loading;
      button.textContent = loading ? '刷新中…' : (button.classList?.contains('primary') ? '刷新模型目录' : '刷新');
    });
    const renderError = () => {
      const message = lastError || '读取 Qoder 状态失败，请重试';
      document.getElementById('app').innerHTML = '<div class="notice warn"><span>' + escapeHtml(message) + '</span> <button type="button" class="primary" data-action="retryState">重试</button></div>';
    };
    const formatTokenCount = (${formatTokenCount.toString()});
    const maxReasoningEffort = (${maxReasoningEffort.toString()});
    const tokenLabel = (value) => {
      if (value === undefined || value === null) return '未提供';
      const numeric = Number(value);
      return Number.isFinite(numeric) ? formatTokenCount(numeric) : String(value);
    };
    const option = (value, label, selected) => '<option value="' + escapeHtml(value) + '"' + (selected ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
    const setting = (key, value) => vscode.postMessage({ type: 'setSetting', key, value });
    const modelSetting = (modelId, key, value) => vscode.postMessage({ type: 'setModelSetting', modelId, key, value });
    const modelContextWindows = (model) => {
      const available = Array.isArray(model.availableContextWindows) ? model.availableContextWindows : [];
      const values = [...new Set([
        ...available,
        ...(model.defaultContextWindow ? [model.defaultContextWindow] : []),
        ...(model.maxContextWindow ? [model.maxContextWindow] : []),
        ...(model.override?.contextWindow ? [model.override.contextWindow] : []),
      ])];
      return values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
    };
    const modelEfforts = (model) => {
      const efforts = Array.isArray(model.efforts) ? model.efforts : [];
      const values = [...new Set([...efforts, ...(model.defaultEffort ? [model.defaultEffort] : []), ...(model.supportsDisabled ? ['off'] : [])])];
      return values.filter((value) => value && value !== 'auto');
    };
    const settingCheckbox = (key, label, checked) =>
      '<label class="setting-row"><input type="checkbox" data-setting="' + escapeHtml(key) + '"' + (checked ? ' checked' : '') + ' />' + escapeHtml(label) + '</label>';
    const settingNumber = (key, label, value, min, max) =>
      '<label class="setting-number"><span>' + escapeHtml(label) + '</span><input type="number" data-setting="' + escapeHtml(key) + '" min="' + escapeHtml(String(min)) + '" max="' + escapeHtml(String(max)) + '" value="' + escapeHtml(String(value ?? '')) + '" /></label>';
    function renderModel(model) {
      const efforts = Array.isArray(model.efforts) ? model.efforts : [];
      const contextWindows = modelContextWindows(model);
      const maxContext = model.maxContextWindow ?? contextWindows[contextWindows.length - 1];
      const policyDefault = model.override?.contextWindowPolicy === 'default'
        ? (model.defaultContextWindow ?? maxContext)
        : maxContext;
      const selectedContext = model.override?.contextWindow ?? policyDefault;
      const contextControl = contextWindows.length
        ? '<label class="model-control"><span>上下文窗口</span><select aria-label="上下文窗口" data-model-setting="contextWindow" data-model-id="' + escapeHtml(model.id) + '">' + contextWindows.map((value) => option(String(value), value === maxContext ? '默认（最大） ' + tokenLabel(value) : tokenLabel(value), selectedContext === value)).join('') + '</select></label>'
        : '<label class="model-control"><span>上下文窗口</span><select aria-label="上下文窗口" disabled><option>模型默认</option></select></label>';
      const effortValues = modelEfforts(model);
      const showEffort = Boolean(model.isReasoning || efforts.length || model.supportsDisabled);
      const fallbackDefaultEffort = model.defaultEffort && model.defaultEffort !== 'auto' ? model.defaultEffort : undefined;
      const defaultEffort = maxReasoningEffort(efforts) ?? fallbackDefaultEffort;
      const selectedEffort = model.override?.reasoningEffort ?? defaultEffort ?? 'auto';
      const defaultEffortLabel = defaultEffort ? '默认（最大）' : '模型默认';
      const effortControl = showEffort
        ? '<label class="model-control"><span>推理强度</span><select aria-label="推理强度" data-model-setting="reasoningEffort" data-model-id="' + escapeHtml(model.id) + '">' + option('auto', defaultEffortLabel, selectedEffort === 'auto') + effortValues.map((value) => option(value, value, selectedEffort === value)).join('') + '</select></label>'
        : '';
      const facts = [
        model.maxContextWindow ? '<span>最大上下文 <strong>' + escapeHtml(tokenLabel(model.maxContextWindow)) + '</strong></span>' : '<span>上下文 <strong>未提供</strong></span>',
        '<span>最大输出 <strong>' + escapeHtml(tokenLabel(model.maxOutputTokens)) + '</strong></span>',
        model.isReasoning ? '<span>推理</span>' : '',
        model.imageInput ? '<span>视觉</span>' : '',
      ].filter(Boolean);
      const overrideLabel = model.override ? '已自定义' : '使用默认（最大）';
      const resetButton = '<button class="model-reset" data-action="resetModel" data-model-id="' + escapeHtml(model.id) + '"' + (model.override ? '' : ' disabled') + '>重置</button>';
      return '<article class="model">' +
        '<div class="model-title"><div class="model-heading"><div class="model-name">' + escapeHtml(model.name) + '</div><div class="model-id">' + escapeHtml(model.id) + '</div></div>' +
        '</div>' +
        '<div class="model-meta">' + facts.join('') + '</div>' +
        '<div class="model-controls' + (effortControl ? '' : ' single') + '">' + contextControl + effortControl + '</div>' +
        '<div class="model-footer"><span>计费 ' + escapeHtml(factorLabel(model)) + '</span><span class="model-footer-actions"><span>' + escapeHtml(overrideLabel) + '</span>' + resetButton + '</span></div>' +
        '</article>';
    }
    const numberLabel = (value) => typeof value === 'number' && Number.isFinite(value)
      ? new Intl.NumberFormat('zh-CN').format(value) : '未提供';
    const percentLabel = (value) => typeof value === 'number' && Number.isFinite(value)
      ? (Number.isInteger(value) ? String(value) : value.toFixed(1)) + '%' : '未提供';
    const dateLabel = (value) => {
      if (value === undefined || value === null) return '';
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
    };
    const timeLabel = (value) => {
      if (value === undefined || value === null) return '';
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date);
    };
    const factorLabel = (model) => {
      if (typeof model.billingLabel === 'string' && model.billingLabel) return model.billingLabel;
      if (typeof model.priceFactor === 'number' && model.priceFactor > 0) return model.priceFactor.toFixed(2).replace(/0+$/, '').replace(/\\.$/, '') + 'x';
      if (model.isFree || model.priceFactor === 0) return '免费（Qoder CLI）';
      return '计费未提供';
    };
    const sessionCreditsMarkup = (state) => {
      const session = state.sessionCredits || {};
      const turns = Number.isFinite(Number(session.turnCount)) ? Math.max(0, Math.floor(Number(session.turnCount))) : 0;
      const total = Number(session.totalCredits);
      if (turns > 0 && Number.isFinite(total)) {
        const last = typeof session.lastCredits === 'number' && Number.isFinite(session.lastCredits)
          ? '，最近一轮 ' + numberLabel(session.lastCredits) : '';
        return '<div class="usage-session">本地会话 credits：<strong>' + escapeHtml(numberLabel(total)) + '</strong>（' + escapeHtml(String(turns)) + ' 次响应' + escapeHtml(last) + '）— 来自 qodercli result.total_credits，不等同于组织配额或余额。</div>';
      }
      return '<div class="usage-session">尚无 qodercli result.total_credits 记录；开始一次 Chat 请求后会显示本地会话 credits（不等同于组织配额或余额）。</div>';
    };
    const usageMarkup = (state) => {
      const usage = state.usage;
      if (!usage || !usage.primary) {
        return '<div class="usage-empty">' + escapeHtml(state.usageMessage || '暂未读取到配额明细（下方显示本地会话 credits 摘要）') + '</div>' + sessionCreditsMarkup(state);
      }
      const bucket = usage.primary;
      const rawPercent = Number(bucket.percentage);
      const percent = Number.isFinite(rawPercent) ? Math.max(0, Math.min(100, rawPercent)) : 0;
      const percentNow = escapeHtml(String(Math.round(percent * 100) / 100));
      const sourceLabel = usage.source === 'organization' ? '组织资源包' : (usage.source === 'personal' ? '个人配额' : '配额');
      const secondary = usage.source !== 'organization' && usage.organization
        ? '<span>组织剩余 <strong>' + escapeHtml(numberLabel(usage.organization.remaining)) + '</strong></span>'
        : '';
      const expiryLabel = dateLabel(usage.expiresAt);
      const expiry = expiryLabel
        ? '<span>方案到期 <strong>' + escapeHtml(expiryLabel) + '</strong></span>'
        : '';
      const unit = escapeHtml(bucket.unit || 'credits');
      return '<div class="usage-layout">' +
        '<div class="usage-topline"><span class="usage-label">' + escapeHtml(sourceLabel) + '</span>' +
        '<div class="usage-stats"><span>总量 <strong>' + escapeHtml(numberLabel(bucket.total)) + '</strong> ' + unit + '</span><span>已用 <strong>' + escapeHtml(numberLabel(bucket.used)) + '</strong>（' + escapeHtml(percentLabel(bucket.percentage)) + '）</span><span>剩余 <strong>' + escapeHtml(numberLabel(bucket.remaining)) + '</strong> ' + unit + '</span></div></div>' +
        '<div class="usage-progress" role="progressbar" aria-label="Qoder 用量使用进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percentNow + '"><span style="width:' + percentNow + '%"></span></div>' +
        '<div class="usage-meta"><span>方案 <strong>' + escapeHtml(usage.plan) + '</strong></span>' + expiry + secondary + '</div></div>' + sessionCreditsMarkup(state);
    };
    function authMarkup(state) {
      const account = state.account || {};
      const loggedIn = account.loggedIn === true;
      const activeAuth = state.patConfigured ? 'pat' : (loggedIn ? 'qodercli' : 'none');
      const localActive = activeAuth === 'qodercli';
      const patActive = activeAuth === 'pat';
      const cliFailed = account.probeError || account.statusError;
      const loading = state.catalogStatus === 'loading';
      const verified = activeAuth !== 'none' && state.loadedFromQoder && !loading && state.catalogStatus !== 'error';
      const connectionLabel = loading ? '正在验证…'
        : activeAuth === 'none' ? (cliFailed ? '状态读取失败' : '未登录')
          : state.catalogStatus === 'error' ? '连接失败'
            : '当前生效：' + (patActive ? 'PAT' : '本地 qodercli') + (verified ? ' · 已验证' : '');
      const localBadge = cliFailed || !loggedIn
        ? '<span class="auth-badge warn">' + (cliFailed ? '探测失败' : '未登录') + '</span>'
        : localActive ? '<span class="auth-badge active">当前使用</span>' : '<span class="auth-badge">被 PAT 覆盖</span>';
      const loginStatus = loggedIn ? '已登录' : (cliFailed ? '未知' : '未登录');
      const pathTitle = account.cliPath ? ' title="' + escapeHtml(account.cliPath) + '"' : '';
      const localCard = '<article class="auth-card' + (localActive ? ' active' : '') + '" aria-label="方式一 · 本地 qodercli">' +
        '<div class="auth-title"><h3>本地 qodercli</h3>' + localBadge + '</div>' +
        '<p class="muted">' + (patActive ? '已检测到 PAT，当前优先使用 PAT；清除 PAT 后自动回退到此方式。' : '直接复用本机终端 qodercli 登录态，默认推荐，无需配置 PAT。') + '</p>' +
        '<dl class="auth-meta">' +
          (account.cliVersion || account.cliPath ? '<dt>CLI 版本</dt><dd' + pathTitle + '>' + escapeHtml(account.cliVersion || '未知') + '</dd>' : '') +
          '<dt>登录状态</dt><dd>' + escapeHtml(loginStatus) + '</dd>' +
          (account.loginMethod ? '<dt>登录方式</dt><dd>' + escapeHtml(account.loginMethod) + '</dd>' : '') +
          (account.userType ? '<dt>用户类型</dt><dd>' + escapeHtml(account.userType) + '</dd>' : '') +
          (account.emailMasked ? '<dt>邮箱</dt><dd>' + escapeHtml(account.emailMasked) + '</dd>' : '') +
        '</dl>' +
        (!loggedIn && !cliFailed ? '<p>终端运行 <code>qodercli login</code> 登录即可使用。</p>' : '') +
        (account.probeError ? '<div class="catalog-state warn" role="status">qodercli 探测失败：' + escapeHtml(account.probeError) + '</div>' : '') +
        (account.statusError ? '<div class="catalog-state warn" role="status">qodercli status 调用失败：' + escapeHtml(account.statusError) + '</div>' : '') +
        (patActive ? '<p class="muted">当前身份信息可能来自 PAT 覆盖下的 qodercli status。</p>' : '') +
        '</article>';
      const patCard = '<article class="auth-card' + (patActive ? ' active' : '') + '" aria-label="方式二 · Personal Access Token">' +
        '<div class="auth-title"><h3>PAT（可选覆盖）</h3>' +
          (patActive ? '<span class="auth-badge active">当前使用 · 覆盖本地</span>' : '<span class="auth-badge">未配置</span>') + '</div>' +
        '<p class="muted">' + (patActive ? '已保存在 VS Code SecretStorage（不回显明文）；清除后自动回退到本地 qodercli 登录。' : '配置后优先于本地 qodercli 登录；适用于 SSH / WSL / 无浏览器环境。') + '</p>' +
        '<div class="auth-actions"><button class="primary" data-action="setPat">' + (patActive ? '更换 PAT' : '配置 PAT') + '</button>' +
          (patActive ? '<button class="danger" data-action="clearPat">清除 PAT</button>' : '') + '</div>' +
        '</article>';
      return '<section class="section account"><div class="section-head"><h2>账号与认证</h2>' +
        '<span class="status"><span class="dot' + (verified ? ' good' : '') + '"></span>' + escapeHtml(connectionLabel) + '</span></div>' +
        '<div class="auth-grid">' + localCard + patCard + '</div></section>';
    }
    function render(state) {
      currentState = state;
      const config = state.config || {};
      const usageLoading = state.usageStatus === 'loading';
      const usageButtonLabel = usageLoading ? '读取中…' : (state.usageStatus === 'error' ? '重试' : '刷新');
      const usageHasQuota = Boolean(state.usage && state.usage.primary);
      const usageStateLabel = usageLoading
        ? '<span class="usage-state"><span class="spinner"></span>正在请求 Qoder 用量</span>'
        : state.usageStatus === 'loaded' && usageHasQuota
          ? '<span class="usage-state good">已更新 ' + escapeHtml(timeLabel(state.usageUpdatedAt)) + '</span>'
          : state.usageStatus === 'error'
            ? '<span class="usage-state warn">读取失败，可重试（显示本地会话 credits）</span>'
            : state.usageStatus === 'unavailable'
              ? '<span class="usage-state warn">暂无配额明细（显示本地会话 credits）</span>'
              : '';
      const allModels = Array.isArray(state.models) ? state.models : [];
      const models = allModels.filter((model) => {
        const haystack = (String(model.name ?? '') + ' ' + String(model.id ?? '') + ' ' + String(model.description ?? '')).toLowerCase();
        return !query || haystack.includes(query.toLowerCase());
      });
      const totalModels = allModels.length;
      const active = document.activeElement;
      const focusedSearch = active?.dataset?.search === 'models';
      const selection = focusedSearch ? [active.selectionStart, active.selectionEnd] : undefined;
      const existingSettings = document.getElementById('globalSettings');
      if (existingSettings) settingsOpen = existingSettings.open;
      document.getElementById('app').innerHTML =
        authMarkup(state) +
        (config.nativeToolLoop === false ? '<div class="notice warn">工具调用已关闭，可在全局设置或高级设置中启用。</div>' : '') +
        '<section class="section"><div class="section-head"><h2>用量</h2><div class="usage-actions">' + usageStateLabel + '<button class="usage-refresh" data-action="refreshUsage"' + (usageLoading ? ' disabled' : '') + '>' + escapeHtml(usageButtonLabel) + '</button></div></div>' + usageMarkup(state) + '</section>' +
        '<section class="section"><div class="section-head"><h2>模型目录<span class="model-count">' + escapeHtml(String(totalModels)) + ' 个</span></h2><div class="actions"><button data-action="refreshModels">刷新</button><input type="search" aria-label="搜索模型名称或 ID" placeholder="搜索名称或 ID" value="' + escapeHtml(query) + '" data-search="models" /></div></div>' +
          (state.catalogStatus === 'loading' ? '<div class="catalog-state" role="status"><span class="spinner"></span> 正在读取模型目录…</div>' : state.catalogMessage ? '<div role="status" class="catalog-state' + (state.catalogStatus === 'error' ? ' warn' : '') + '">' + escapeHtml(state.catalogMessage) + '</div>' : '') +
          (models.length ? '<div class="models">' + models.map(renderModel).join('') + '</div>' : '<div class="empty">没有匹配的模型。</div>') +
        '</section>' +
        '<details class="section settings-panel" id="globalSettings"' + (settingsOpen ? ' open' : '') + '>' +
          '<summary class="settings-summary"><span class="settings-chevron" aria-hidden="true">▸</span><span class="settings-summary-title">高级设置（排障 / 超时）</span><span class="muted settings-summary-subtitle">点击展开 · qoderBridge.*</span><button type="button" data-action="openSettings">在设置中打开</button></summary>' +
          '<div class="settings-body"><div class="settings-grid">' +
            settingCheckbox('nativeToolLoop', '原生工具循环', config.nativeToolLoop !== false) +
            settingCheckbox('includePartialMessages', '流式增量消息', config.includePartialMessages !== false) +
            settingCheckbox('debugLogging', '调试日志', config.debugLogging === true) +
            settingNumber('nativeToolResultTimeoutMs', '工具结果超时（毫秒）', config.nativeToolResultTimeoutMs, 5000, 1800000) +
            settingNumber('sdkIdleTimeoutMs', 'CLI 空闲超时（毫秒）', config.sdkIdleTimeoutMs, 30000, 1800000) +
            settingNumber('maxNativeTools', '最大原生工具数', config.maxNativeTools, 8, 128) +
            settingNumber('maxInlineReferenceChars', '内联引用最大字符数', config.maxInlineReferenceChars, 0, 100000) +
          '</div></div>' +
        '</details>';
      catalogButtons(state.catalogStatus === 'loading');
      const settingsDetails = document.getElementById('globalSettings');
      if (settingsDetails) {
        settingsDetails.open = settingsOpen;
        settingsDetails.addEventListener('toggle', () => { settingsOpen = settingsDetails.open; });
      }
      if (focusedSearch) {
        const search = document.querySelector('[data-search="models"]');
        search?.focus();
        if (selection) search?.setSelectionRange(...selection);
      }
    }
    document.addEventListener('click', (event) => {
      const target = event.target.closest('[data-action]');
      if (!target || target.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      if (target.dataset.action === 'retryState') {
        lastError = '';
        feedback('');
      }
      if (target.dataset.action === 'refreshUsage') {
        target.disabled = true;
        target.textContent = '读取中…';
      }
      if (target.dataset.action === 'refreshModels') catalogButtons(true);
      if (target.dataset.action === 'resetModel') {
        feedback('正在保存…');
        vscode.postMessage({ type: 'resetModel', modelId: target.dataset.modelId });
        return;
      }
      vscode.postMessage({ type: target.dataset.action });
    });
    document.addEventListener('change', (event) => {
      const target = event.target.closest('[data-model-setting]');
      if (!target) return;
      const value = target.dataset.modelSetting === 'contextWindow' && target.value !== '__model_default__'
        ? Number(target.value) : target.value;
      feedback('正在保存…');
      modelSetting(target.dataset.modelId, target.dataset.modelSetting, value);
    });
    document.addEventListener('change', (event) => {
      const target = event.target.closest('[data-setting]');
      if (!target) return;
      const key = target.dataset.setting;
      const value = target.type === 'checkbox' ? target.checked : (target.type === 'number' ? Number(target.value) : target.value);
      feedback('正在保存…');
      setting(key, value);
    });
    document.addEventListener('input', (event) => {
      const target = event.target.closest('[data-search]');
      if (!target) return;
      const value = target.value;
      query = value;
      if (currentState) {
        render(currentState);
        const search = document.querySelector('[data-search="models"]');
        if (search) {
          search.focus();
          search.setSelectionRange(value.length, value.length);
        }
      }
    });
    window.addEventListener('message', (event) => {
      if (event.data?.type === 'state') {
        lastError = '';
        render(event.data.state);
      }
      if (event.data?.type === 'saved') feedback('已保存到用户设置');
      if (event.data?.type === 'error') {
        const message = event.data.message || '读取 Qoder 状态失败，请重试';
        lastError = message;
        feedback(message, true);
        catalogButtons(false);
        if (!currentState) renderError();
      }
    });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
