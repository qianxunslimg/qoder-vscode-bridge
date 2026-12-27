import * as vscode from 'vscode';
import {
  REASONING_EFFORTS,
  readModelOverrides,
  type ModelOverride,
  type ModelOverrides,
  type ReasoningEffort,
} from './config.js';
import { fallbackModelDescriptors } from './modelCatalog.js';

export interface QoderControlCenterOptions {
  readonly showLog?: () => void;
}

export interface QoderControlCenterProvider {
  refreshModels(): Promise<boolean>;
  getCatalogSnapshot?(options?: {
    force?: boolean;
    allowNetwork?: boolean;
  }): Promise<{ readonly models: readonly { readonly id: string; readonly name: string }[] }> | {
    readonly models: readonly { readonly id: string; readonly name: string }[];
  };
  getCliStatus?(force?: boolean): Promise<{
    readonly loggedIn: boolean;
    readonly version?: string;
    readonly authSource?: string;
    readonly accountType?: string;
    readonly loginMethod?: string;
    readonly userType?: string;
    readonly email?: string;
    readonly username?: string;
  }>;
  getProbeInfo?(force?: boolean): Promise<{
    readonly cliPath: string;
    readonly version: string;
    readonly helpAvailable: boolean;
  }>;
  getCreditsSnapshot?(): {
    readonly turnCount: number;
    readonly totalCredits: number;
    readonly lastCredits?: number;
    readonly updatedAt?: number;
  };
}

export interface QoderControlCenterTokenStore {
  get(): Promise<string | undefined>;
  set(token: string): Promise<void>;
  clear(): Promise<void>;
}

type ControlCenterAction =
  | 'loginStatus'
  | 'refreshModels'
  | 'setPat'
  | 'clearPat'
  | 'modelOverrides'
  | 'openSettings'
  | 'showLog';

interface ControlCenterItem extends vscode.QuickPickItem {
  readonly action: ControlCenterAction;
}

interface ModelPickItem extends vscode.QuickPickItem {
  readonly modelId: string;
}

interface FieldPickItem extends vscode.QuickPickItem {
  readonly key: 'reasoningEffort' | 'contextWindow' | null;
}

interface EffortPickItem extends vscode.QuickPickItem {
  readonly value?: ReasoningEffort;
}

export function updateModelOverride(
  current: ModelOverrides,
  modelId: string,
  patch: Partial<ModelOverride> | null,
): ModelOverrides {
  const id = modelId.trim();
  if (!id) return { ...current };
  const next: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(current)) {
    next[key] = { ...value };
  }
  if (patch === null) {
    delete next[id];
  } else {
    next[id] = { ...(next[id] ?? {}), ...patch };
  }
  return readModelOverrides(next);
}

function describeOverride(override: ModelOverride | undefined): string {
  if (!override) return '默认自动';
  const parts: string[] = [];
  if (override.contextWindow !== undefined) {
    parts.push(`上下文 ${override.contextWindow}`);
  }
  if (override.contextWindowPolicy) {
    parts.push(`上下文策略 ${override.contextWindowPolicy}`);
  }
  if (override.reasoningEffort) {
    parts.push(`推理 ${override.reasoningEffort}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '默认自动';
}

export class QoderControlCenter implements vscode.Disposable {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: QoderControlCenterProvider,
    private readonly tokenStore: QoderControlCenterTokenStore,
    private readonly options: QoderControlCenterOptions = {},
  ) {}

  public async open(): Promise<void> {
    while (true) {
      const selected = await vscode.window.showQuickPick(this.buildMenuItems(), {
        title: 'Qoder Bridge Control Center',
        placeHolder: '选择 Qoder Bridge 操作（Esc 关闭）',
        ignoreFocusOut: true,
      });
      if (!selected) return;
      try {
        await this.runAction(selected.action);
      } catch (error) {
        await this.showMessage(
          'error',
          `Qoder Bridge 操作失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  public accountChanged(): void {
    // Catalog caches are invalidated by provider.refreshModels; the QuickPick hub
    // reads live state whenever it is opened, so there is no persisted view state.
  }

  public dispose(): void {
    // No persistent resources.
  }

  public async showLoginStatus(): Promise<void> {
    const pat = await this.safeGetPat();
    const lines: string[] = [
      `Personal Access Token：${pat
        ? '已配置（SecretStorage 或 QODER_PERSONAL_ACCESS_TOKEN）'
        : '未配置（使用 qodercli 本地登录）'}`,
    ];
    try {
      const probe = await this.provider.getProbeInfo?.(false);
      if (probe) {
        lines.push(`qodercli：${probe.version}（${probe.cliPath}）`);
      }
    } catch (error) {
      lines.push(`qodercli 探测失败：${error instanceof Error ? error.message : String(error)}`);
    }
    let verifiedLogin = false;
    try {
      const status = await this.provider.getCliStatus?.(false);
      if (status) {
        verifiedLogin = status.loggedIn;
        lines.push(`本地登录：${status.loggedIn ? '已登录' : '未登录'}`);
        if (status.version) lines.push(`CLI 版本：${status.version}`);
        if (status.authSource) lines.push(`认证来源：${status.authSource}`);
        if (status.accountType) lines.push(`账户类型：${status.accountType}`);
        if (status.userType) lines.push(`用户类型：${status.userType}`);
        if (status.loginMethod) lines.push(`登录方式：${status.loginMethod}`);
        if (status.email) lines.push(`邮箱：${status.email}`);
      }
    } catch (error) {
      lines.push(`qodercli status 调用失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (pat && !verifiedLogin) {
      lines.push('已配置 PAT：请求会通过 QODER_PERSONAL_ACCESS_TOKEN 注入 qodercli。');
    }
    const credits = this.provider.getCreditsSnapshot?.();
    if (credits && credits.turnCount > 0) {
      lines.push(`本次会话累计 credits：${credits.totalCredits}（${credits.turnCount} 次响应）`);
    }
    lines.push('');
    lines.push('提示：未登录时在终端运行 qodercli login，或设置可选 PAT。');
    await this.showMessage('information', lines.join('\n'));
  }

  public async refreshModels(): Promise<boolean> {
    const loaded = await this.provider.refreshModels();
    await this.showMessage(
      loaded ? 'information' : 'warning',
      loaded
        ? 'Qoder 模型目录已从 qodercli 刷新。'
        : '无法从 qodercli 读取模型目录，已保留内置回退模型列表。',
    );
    return loaded;
  }

  public async setPat(): Promise<boolean> {
    const input = await vscode.window.showInputBox({
      title: '设置可选 Qoder Personal Access Token',
      prompt: '粘贴 Qoder PAT；它将保存在 VS Code SecretStorage 中。留空取消。',
      password: true,
      ignoreFocusOut: true,
      placeHolder: '可选：本地 qodercli 已登录时无需设置',
    });
    const normalized = input?.trim();
    if (!normalized) return false;
    if (typeof this.tokenStore.set !== 'function') {
      throw new Error('VS Code SecretStorage 不可用。');
    }
    await this.tokenStore.set(normalized);
    const loaded = await this.provider.refreshModels();
    await this.showMessage(
      loaded ? 'information' : 'warning',
      loaded
        ? 'Qoder PAT 已安全保存；模型目录已就绪。'
        : 'Qoder PAT 已安全保存，但暂时无法读取模型目录；稍后可重试刷新。',
    );
    return true;
  }

  public async clearPat(): Promise<void> {
    if (typeof this.tokenStore.clear !== 'function') {
      throw new Error('VS Code SecretStorage 不可用。');
    }
    await this.tokenStore.clear();
    await this.provider.refreshModels();
    await this.showMessage('information', 'Qoder PAT 已清除；后续将使用 qodercli 本地登录。');
  }

  public async configureModelOverride(): Promise<void> {
    let models: { id: string; name: string }[] = [];
    try {
      const snapshot = await this.provider.getCatalogSnapshot?.({ allowNetwork: false });
      if (snapshot?.models) {
        models = snapshot.models.map((model) => ({ id: model.id, name: model.name }));
      }
    } catch {
      models = [];
    }
    if (models.length === 0) {
      models = fallbackModelDescriptors().map((model) => ({ id: model.id, name: model.name }));
    }
    const config = vscode.workspace.getConfiguration('qoderBridge');
    const overrides = readModelOverrides(config.get('modelOverrides', {}));
    const modelItems: ModelPickItem[] = models.map((model) => ({
      label: model.name,
      description: describeOverride(overrides[model.id]),
      modelId: model.id,
    }));
    const modelPick = await vscode.window.showQuickPick(modelItems, {
      title: '选择要配置覆盖的 Qoder 模型',
      placeHolder: '选择模型（Esc 返回）',
      ignoreFocusOut: true,
    });
    if (!modelPick) return;

    const fieldItems: FieldPickItem[] = [
      { label: '推理强度', description: '覆盖 --reasoning-effort', key: 'reasoningEffort' },
      { label: '上下文窗口', description: '覆盖 --context-window', key: 'contextWindow' },
      { label: '清除该模型覆盖', description: '恢复默认自动行为', key: null },
    ];
    const fieldPick = await vscode.window.showQuickPick(fieldItems, {
      title: `${modelPick.label}：选择要修改的项目`,
      ignoreFocusOut: true,
    });
    if (!fieldPick) return;

    if (fieldPick.key === null) {
      const next = updateModelOverride(overrides, modelPick.modelId, null);
      await this.saveModelOverrides(config, next);
      await this.showMessage('information', `已清除模型 ${modelPick.label} 的覆盖设置。`);
      return;
    }

    if (fieldPick.key === 'reasoningEffort') {
      const effortItems: EffortPickItem[] = [
        { label: '自动（清除覆盖）', description: '不发送 --reasoning-effort' },
        ...REASONING_EFFORTS.map((effort) => ({
          label: effort,
          description: effort === 'off' ? '显式关闭思考（模型支持时）' : undefined,
          value: effort,
        })),
      ];
      const effortPick = await vscode.window.showQuickPick(effortItems, {
        title: `${modelPick.label}：选择推理强度`,
        ignoreFocusOut: true,
      });
      if (!effortPick) return;
      const patch: Partial<ModelOverride> = { reasoningEffort: effortPick.value };
      const next = updateModelOverride(overrides, modelPick.modelId, patch);
      await this.saveModelOverrides(config, next);
      await this.showMessage(
        'information',
        effortPick.value
          ? `已为 ${modelPick.label} 设置推理强度：${effortPick.value}。`
          : `已清除 ${modelPick.label} 的推理强度覆盖。`,
      );
      return;
    }

    const currentWindow = overrides[modelPick.modelId]?.contextWindow;
    const input = await vscode.window.showInputBox({
      title: `${modelPick.label}：设置上下文窗口`,
      prompt: '输入上下文窗口 token 数（1024-10000000）；留空清除覆盖。',
      value: currentWindow ? String(currentWindow) : '',
      ignoreFocusOut: true,
      validateInput: (value) => {
        const trimmed = value.trim();
        if (!trimmed) return undefined;
        const numeric = Number(trimmed);
        if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 1024 || numeric > 10_000_000) {
          return '请输入 1024 到 10000000 之间的整数。';
        }
        return undefined;
      },
    });
    if (input === undefined) return;
    const trimmed = input.trim();
    const patch: Partial<ModelOverride> = trimmed
      ? { contextWindow: Math.floor(Number(trimmed)) }
      : { contextWindow: undefined };
    const next = updateModelOverride(overrides, modelPick.modelId, patch);
    await this.saveModelOverrides(config, next);
    await this.showMessage(
      'information',
      trimmed
        ? `已为 ${modelPick.label} 设置上下文窗口：${Math.floor(Number(trimmed))}。`
        : `已清除 ${modelPick.label} 的上下文窗口覆盖。`,
    );
  }

  public async openSettings(): Promise<void> {
    const commands = vscode.commands as unknown as {
      executeCommand?: (command: string, ...args: unknown[]) => Thenable<unknown> | unknown;
    };
    if (typeof commands?.executeCommand === 'function') {
      await commands.executeCommand('workbench.action.openSettings', 'qoderBridge');
    }
  }

  public async showLog(): Promise<void> {
    if (this.options.showLog) {
      this.options.showLog();
      return;
    }
    const commands = vscode.commands as unknown as {
      executeCommand?: (command: string, ...args: unknown[]) => Thenable<unknown> | unknown;
    };
    if (typeof commands?.executeCommand === 'function') {
      await commands.executeCommand('workbench.action.output.toggleOutput');
    }
  }

  private buildMenuItems(): ControlCenterItem[] {
    return [
      {
        label: '登录状态',
        description: 'qodercli status / 可选 PAT / 会话 credits',
        action: 'loginStatus',
      },
      {
        label: '刷新模型目录',
        description: '重新读取 qodercli --list-models',
        action: 'refreshModels',
      },
      {
        label: '设置可选 Personal Access Token',
        description: '本地已登录时无需设置；保存到 SecretStorage',
        action: 'setPat',
      },
      {
        label: '清除 Personal Access Token',
        description: '移除 SecretStorage 中的 PAT，改用本地登录',
        action: 'clearPat',
      },
      {
        label: '配置模型推理强度 / 上下文窗口覆盖',
        description: '写入 qoderBridge.modelOverrides',
        action: 'modelOverrides',
      },
      {
        label: '打开 Bridge 设置',
        description: '打开 VS Code 设置中的 qoderBridge 配置项',
        action: 'openSettings',
      },
      {
        label: '查看 Qoder Bridge 日志',
        description: '显示诊断 OutputChannel（不含提示词或令牌）',
        action: 'showLog',
      },
    ];
  }

  private async runAction(action: ControlCenterAction): Promise<void> {
    switch (action) {
      case 'loginStatus':
        await this.showLoginStatus();
        return;
      case 'refreshModels':
        await this.refreshModels();
        return;
      case 'setPat':
        await this.setPat();
        return;
      case 'clearPat':
        await this.clearPat();
        return;
      case 'modelOverrides':
        await this.configureModelOverride();
        return;
      case 'openSettings':
        await this.openSettings();
        return;
      case 'showLog':
        await this.showLog();
        return;
    }
  }

  private async saveModelOverrides(
    config: vscode.WorkspaceConfiguration,
    overrides: ModelOverrides,
  ): Promise<void> {
    await config.update('modelOverrides', overrides, vscode.ConfigurationTarget.Global);
  }

  private async safeGetPat(): Promise<string | undefined> {
    try {
      const value = await this.tokenStore.get();
      return typeof value === 'string' && value.trim() ? value.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private async showMessage(
    kind: 'information' | 'warning' | 'error',
    message: string,
  ): Promise<void> {
    const window = vscode.window as unknown as Record<string, unknown>;
    const name = kind === 'information'
      ? 'showInformationMessage'
      : (kind === 'warning' ? 'showWarningMessage' : 'showErrorMessage');
    const fn = window?.[name];
    if (typeof fn !== 'function') return;
    try {
      await (fn as (this: unknown, text: string) => Thenable<unknown>).call(vscode.window, message);
    } catch {
      // Notifications must not break hub navigation.
    }
  }
}
