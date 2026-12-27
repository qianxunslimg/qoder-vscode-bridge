import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import type { UsageInfo } from '@qoder-ai/qoder-agent-sdk';
import type { QoderModelProvider } from './provider.js';
import type { TokenStore } from './tokenStore.js';
import { usageSnapshotFromInfo, type UsageSnapshot } from './usagePresentation.js';

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const RETRY_DELAYS_MS = [60_000, 120_000, 240_000, 600_000] as const;
const RETRY_JITTER_RATIO = 0.1;
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 });
const dateTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

interface UsageFetchOptions {
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

type UsageSource = Pick<QoderModelProvider, 'getCachedUsage' | 'onDidChangeUsage'> & {
  fetchUsage(
    pat: string,
    cwd: string,
    options?: UsageFetchOptions,
  ): Promise<UsageInfo | null>;
};
type TokenSource = Pick<TokenStore, 'get'>;
type State = 'loading' | 'loaded' | 'unavailable' | 'error';

function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function retryDelayMs(failureCount: number): number {
  const index = Math.max(0, Math.min(failureCount - 1, RETRY_DELAYS_MS.length - 1));
  const base = RETRY_DELAYS_MS[index];
  return base + Math.floor(base * RETRY_JITTER_RATIO * Math.random());
}

export class QoderUsageStatusBar implements vscode.Disposable {
  private readonly subscription: vscode.Disposable;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private started = false;
  private requestId = 0;
  private failureCount = 0;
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
    if (this.disposed || this.started) return;
    this.started = true;
    void this.refresh();
  }

  public async reset(): Promise<void> {
    this.clearTimer();
    this.abortActiveRequest();
    this.requestId += 1;
    this.identity = undefined;
    this.failureCount = 0;
    this.snapshot = undefined;
    this.fetchedAt = undefined;
    this.state = 'loading';
    this.message = '正在读取 Qoder 用量';
    this.render();
    await this.refresh();
  }

  public async refresh(): Promise<void> {
    if (this.disposed) return;
    this.clearTimer();
    const requestId = ++this.requestId;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const current = () =>
      !this.disposed && requestId === this.requestId && !controller.signal.aborted;
    let failed = false;
    try {
      const pat = await this.tokenStore.get();
      if (!current()) return;
      const cwd = this.workspaceCwd();
      const identity = pat && cwd ? `${cwd}\u0000${hashSecret(pat)}` : undefined;
      if (identity !== this.identity) {
        this.identity = identity;
        this.snapshot = undefined;
        this.fetchedAt = undefined;
        this.failureCount = 0;
      }
      if (!pat || !cwd) {
        this.failureCount = 0;
        this.state = 'unavailable';
        this.message = !pat ? '请先配置 Qoder PAT' : '请先打开一个工作区';
        this.render();
        return;
      }

      this.state = 'loading';
      this.message = '正在读取 Qoder 用量';
      this.render();
      const usage = await this.provider.fetchUsage(pat, cwd, {
        signal: controller.signal,
      });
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
        this.failureCount = 0;
        this.state = 'unavailable';
        this.message = 'Qoder 未返回可用的配额明细';
      } else {
        this.snapshot = snapshot;
        this.fetchedAt = this.provider.getCachedUsage(pat, cwd)?.fetchedAt ?? Date.now();
        this.failureCount = 0;
        this.state = 'loaded';
        this.message = '';
      }
      this.render();
    } catch {
      if (!current()) return;
      failed = true;
      this.failureCount += 1;
      this.state = 'error';
      this.message = '用量读取失败';
      this.render();
    } finally {
      if (this.controller === controller) {
        this.controller = undefined;
      }
      if (!this.disposed && requestId === this.requestId && !controller.signal.aborted) {
        this.scheduleNext(failed);
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.abortActiveRequest();
    this.requestId += 1;
    this.subscription.dispose();
  }

  private scheduleNext(failed: boolean): void {
    if (this.disposed || !this.started) return;
    const delay = failed ? retryDelayMs(this.failureCount) : REFRESH_INTERVAL_MS;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private abortActiveRequest(): void {
    this.controller?.abort();
    this.controller = undefined;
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
    const updated = this.fetchedAt === undefined
      ? '未知'
      : dateTimeFormat.format(new Date(this.fetchedAt));
    const note = this.state === 'error' || this.state === 'unavailable'
      ? `${this.message}，显示上次结果\n`
      : this.state === 'loading' ? '正在刷新，显示上次结果\n' : '';
    const label = this.snapshot?.source === 'organization' ? '组织资源包' : '个人配额';
    this.item.text = `Qoder ${used} / ${total}`;
    this.item.tooltip = `${note}${label}\n已用 ${used} / ${total} ${unit}\n剩余 ${remaining} ${unit}\n上次更新 ${updated}\n点击打开 Qoder 控制中心`;
  }
}
