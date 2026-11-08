import * as vscode from 'vscode';
import type { QoderModelProvider } from './provider.js';
import type { TokenStore } from './tokenStore.js';
import { usageSnapshotFromInfo, type UsageSnapshot } from './usagePresentation.js';

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 });

type UsageSource = Pick<QoderModelProvider, 'fetchUsage' | 'getCachedUsage' | 'onDidChangeUsage'>;
type TokenSource = Pick<TokenStore, 'get'>;
type State = 'loading' | 'loaded' | 'unavailable' | 'error';

export class QoderUsageStatusBar implements vscode.Disposable {
  private readonly subscription: vscode.Disposable;
  private timer: ReturnType<typeof setInterval> | undefined;
  private requestId = 0;
  private disposed = false;
  private identity: string | undefined;
  private snapshot: UsageSnapshot | undefined;
  private fetchedAt: number | undefined;
  private state: State = 'loading';
  private message = '正在读取 Qoder 用量';

  public constructor(
    private readonly item: vscode.StatusBarItem,
    private readonly provider: UsageSource,
    private readonly tokenStore: TokenSource,
    private readonly workspaceCwd: () => string | undefined,
  ) {
    this.item.command = 'qoderBridge.openControlCenter';
    this.render();
    this.item.show();
    this.subscription = provider.onDidChangeUsage(() => { void this.refresh(); });
  }

  public start(): void {
    if (this.disposed || this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => { void this.refresh(); }, REFRESH_INTERVAL_MS);
  }

  public async reset(): Promise<void> {
    this.requestId += 1;
    this.identity = undefined;
    this.snapshot = undefined;
    this.fetchedAt = undefined;
    this.state = 'loading';
    this.message = '正在读取 Qoder 用量';
    this.render();
    await this.refresh();
  }

  public async refresh(): Promise<void> {
    if (this.disposed) return;
    const requestId = ++this.requestId;
    const current = () => !this.disposed && requestId === this.requestId;
    try {
      const pat = await this.tokenStore.get();
      if (!current()) return;
      const cwd = this.workspaceCwd();
      const identity = pat && cwd ? `${cwd}\u0000${pat}` : undefined;
      if (identity !== this.identity) {
        this.identity = identity;
        this.snapshot = undefined;
        this.fetchedAt = undefined;
      }
      if (!pat || !cwd) {
        this.state = 'unavailable';
        this.message = !pat ? '请先配置 Qoder PAT' : '请先打开一个工作区';
        this.render();
        return;
      }

      this.state = 'loading';
      this.message = '正在读取 Qoder 用量';
      this.render();
      const usage = await this.provider.fetchUsage(pat, cwd);
      if (!current()) return;
      if (await this.tokenStore.get() !== pat || this.workspaceCwd() !== cwd) {
        if (current()) await this.reset();
        return;
      }
      if (!current()) return;
      const snapshot = usage ? usageSnapshotFromInfo(usage) : undefined;
      const primary = snapshot?.primary;
      if (!primary || primary.total === undefined || primary.total <= 0 ||
          primary.used === undefined || primary.used < 0) {
        this.state = 'unavailable';
        this.message = 'Qoder 未返回可用的配额明细';
      } else {
        this.snapshot = snapshot;
        this.fetchedAt = this.provider.getCachedUsage(pat, cwd)?.fetchedAt ?? Date.now();
        this.state = 'loaded';
        this.message = '';
      }
      this.render();
    } catch {
      if (!current()) return;
      this.state = 'error';
      this.message = '用量读取失败';
      this.render();
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.requestId += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.subscription.dispose();
  }

  private render(): void {
    if (this.disposed) return;
    const bucket = this.snapshot?.primary;
    if (!bucket || bucket.used === undefined || bucket.total === undefined || bucket.total <= 0) {
      this.item.text = 'Qoder --';
      this.item.tooltip = `${this.message}\n点击打开 Qoder 控制中心`;
      return;
    }
    const used = numberFormat.format(bucket.used);
    const total = numberFormat.format(bucket.total);
    const unit = bucket.unit;
    const remaining = bucket.remaining === undefined ? '未提供' : numberFormat.format(bucket.remaining);
    const updated = this.fetchedAt === undefined ? '未知' : new Date(this.fetchedAt).toLocaleString();
    const note = this.state === 'error' || this.state === 'unavailable'
      ? `${this.message}，显示上次结果\n`
      : this.state === 'loading' ? '正在刷新，显示上次结果\n' : '';
    const label = this.snapshot?.source === 'organization' ? '组织资源包' : '个人配额';
    this.item.text = `Qoder ${used} / ${total}`;
    this.item.tooltip = `${note}${label}\n已用 ${used} / ${total} ${unit}\n剩余 ${remaining} ${unit}\n上次更新 ${updated}\n点击打开 Qoder 控制中心`;
  }
}
