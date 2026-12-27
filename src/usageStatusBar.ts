import type * as vscode from 'vscode';
import type { UsageBucketSnapshot, UsageSnapshot } from './usagePresentation.js';

export interface QoderCreditsSnapshot {
  readonly turnCount: number;
  readonly totalCredits: number;
  readonly lastCredits?: number;
  readonly updatedAt?: number;
}

export interface QoderCreditsSource {
  getCreditsSnapshot(): QoderCreditsSnapshot;
  onDidChangeCredits(listener: () => void): vscode.Disposable;
  getCreditSourceDescription?(): string;
  getUsageSnapshot?(): UsageSnapshot | undefined;
  refreshUsage?(): Promise<unknown> | unknown;
  onDidChangeUsage?(listener: () => void): vscode.Disposable;
}

function formatCredits(value: number): string {
  if (!Number.isFinite(value)) return '--';
  const rounded = Math.round(value * 100) / 100;
  const [whole, fraction] = String(rounded).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction ? `${grouped}.${fraction}` : grouped;
}

function formatTime(timestamp: number | undefined): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '未知';
  try {
    return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

function formatQuotaValue(value: number | undefined, unit: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未提供';
  return `${formatCredits(value)} ${unit}`;
}

function usageSourceLabel(usage: UsageSnapshot): string {
  if (usage.source === 'organization') return '组织资源包';
  if (usage.source === 'personal') return '个人配额';
  return '配额';
}

function bucketTooltipLines(label: string, bucket: UsageBucketSnapshot, remainingOverride?: number): string[] {
  const used = formatQuotaValue(bucket.used, bucket.unit);
  const total = formatQuotaValue(bucket.total, bucket.unit);
  const remaining = formatQuotaValue(remainingOverride ?? bucket.remaining, bucket.unit);
  const percent = typeof bucket.percentage === 'number' && Number.isFinite(bucket.percentage)
    ? `${Math.round(bucket.percentage * 100) / 100}%`
    : '未提供';
  return [
    `${label}：已用 ${used} / 总量 ${total}（${percent}），剩余 ${remaining}`,
  ];
}

export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const RETRY_DELAYS_MS = [60_000, 120_000, 240_000, 600_000] as const;
const RETRY_JITTER_RATIO = 0.1;

export function retryDelayMs(failureCount: number, random: () => number = Math.random): number {
  const index = Math.max(0, Math.min(Math.max(1, failureCount) - 1, RETRY_DELAYS_MS.length - 1));
  const base = RETRY_DELAYS_MS[index];
  const jitter = (random() * 2 - 1) * RETRY_JITTER_RATIO;
  return Math.max(1_000, Math.round(base * (1 + jitter)));
}

export class QoderUsageStatusBar implements vscode.Disposable {
  private subscription?: vscode.Disposable;
  private usageSubscription?: vscode.Disposable;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight = false;
  private failureCount = 0;
  private usageRequestId = 0;
  private disposed = false;

  constructor(
    private readonly item: vscode.StatusBarItem,
    private readonly source: QoderCreditsSource,
  ) {}

  public start(): void {
    if (this.disposed) return;
    if (!this.subscription) {
      this.subscription = this.source.onDidChangeCredits(() => this.refresh());
    }
    if (!this.usageSubscription && typeof this.source.onDidChangeUsage === 'function') {
      this.usageSubscription = this.source.onDidChangeUsage(() => this.refresh());
    }
    this.refresh();
    this.requestUsageRefresh();
  }

  public reset(): void {
    if (this.disposed) return;
    this.failureCount = 0;
    this.refresh();
    this.requestUsageRefresh(true);
  }

  public refresh(): void {
    if (this.disposed) return;
    const snapshot = this.source.getCreditsSnapshot();
    const turnCount = Math.max(0, Math.floor(snapshot.turnCount || 0));
    const hasCredits = turnCount > 0 && Number.isFinite(snapshot.totalCredits);
    const usage = this.source.getUsageSnapshot?.();
    const primary = usage?.primary;
    if (usage && primary) {
      this.renderUsage(usage, primary, snapshot, turnCount, hasCredits);
      this.item.command = 'qoderBridge.openControlCenter';
      this.item.show();
      return;
    }
    if (!hasCredits) {
      this.item.text = 'Qoder --';
      this.item.tooltip = [
        'Qoder 本轮会话 credits',
        '',
        '尚无 qodercli result.total_credits 记录。开始一次 Chat 请求后会显示最近返回的 credits。',
        '这是本地会话遥测，不等同于组织配额/余额。',
        '点击打开 Control Center。',
      ].join('\n');
    } else {
      const total = formatCredits(snapshot.totalCredits);
      const last = typeof snapshot.lastCredits === 'number' && Number.isFinite(snapshot.lastCredits)
        ? formatCredits(snapshot.lastCredits)
        : '未提供';
      this.item.text = `Qoder ${total} credits`;
      this.item.tooltip = [
        'Qoder 本轮会话 credits',
        '',
        `累计：${total} credits（${turnCount} 次响应）`,
        `最近一轮：${last}`,
        `数据来源：${this.source.getCreditSourceDescription?.() ?? 'qodercli result.total_credits'}`,
        `更新：${formatTime(snapshot.updatedAt)}`,
        '',
        '这是本地会话遥测，不等同于组织配额或余额。点击打开 Control Center。',
      ].join('\n');
    }
    this.item.command = 'qoderBridge.openControlCenter';
    this.item.show();
  }

  private renderUsage(
    usage: UsageSnapshot,
    primary: UsageBucketSnapshot,
    snapshot: QoderCreditsSnapshot,
    turnCount: number,
    hasCredits: boolean,
  ): void {
    const unit = primary.unit || 'credits';
    const hasTotal = typeof primary.total === 'number' && Number.isFinite(primary.total) && primary.total > 0;
    const hasUsed = typeof primary.used === 'number' && Number.isFinite(primary.used);
    const hasRemaining = typeof primary.remaining === 'number' && Number.isFinite(primary.remaining);
    let used: number | undefined;
    if (hasUsed) {
      used = Math.max(0, primary.used as number);
    } else if (hasRemaining && hasTotal) {
      used = Math.max(0, (primary.total as number) - (primary.remaining as number));
    }
    let remaining: number | undefined;
    if (hasRemaining) {
      remaining = primary.remaining;
    } else if (used !== undefined && hasTotal) {
      remaining = Math.max(0, (primary.total as number) - used);
    }
    if (used !== undefined && hasTotal) {
      this.item.text = `Qoder 已用 ${formatCredits(used)} / ${formatCredits(primary.total as number)}`;
    } else if (remaining !== undefined) {
      this.item.text = `Qoder 剩 ${formatCredits(remaining)} ${unit}`;
    } else if (typeof primary.percentage === 'number' && Number.isFinite(primary.percentage)) {
      this.item.text = `Qoder ${Math.round(primary.percentage)}% 已用`;
    } else {
      this.item.text = 'Qoder 配额';
    }
    const tooltip = [
      `Qoder 配额（${usageSourceLabel(usage)}）`,
      '',
      ...bucketTooltipLines(usageSourceLabel(usage), primary, remaining),
      ...(usage.organization && usage.organization !== primary
        ? bucketTooltipLines('组织资源包', usage.organization)
        : []),
      ...(usage.personal && usage.personal !== primary
        ? bucketTooltipLines('个人配额', usage.personal)
        : []),
      `方案：${usage.plan}`,
    ];
    if (usage.expiresAt) {
      tooltip.push(`到期：${new Date(usage.expiresAt).toLocaleString('zh-CN', { hour12: false })}`);
    }
    tooltip.push('数据来源：qodercli --sdk daemon.get_usage_info');
    if (hasCredits) {
      tooltip.push(`本地会话累计：${formatCredits(snapshot.totalCredits)} credits（${turnCount} 次响应）`);
    }
    tooltip.push('', '点击打开 Control Center。');
    this.item.tooltip = tooltip.join('\n');
  }

  private requestUsageRefresh(force = false): void {
    if (this.disposed) return;
    if (this.inFlight && !force) return;
    this.clearTimer();
    const requestId = ++this.usageRequestId;
    this.inFlight = true;
    let result: Promise<unknown>;
    let syncFailure = false;
    try {
      const refresh = this.source.refreshUsage;
      result = typeof refresh === 'function'
        ? Promise.resolve(refresh.call(this.source))
        : Promise.resolve();
    } catch {
      syncFailure = true;
      result = Promise.resolve();
    }
    let failed = syncFailure;
    result.then(
      () => { failed = syncFailure; },
      () => { failed = true; },
    ).then(() => {
      if (this.disposed || requestId !== this.usageRequestId) return;
      this.inFlight = false;
      if (failed) {
        this.failureCount += 1;
      } else {
        this.failureCount = 0;
        this.refresh();
      }
      this.scheduleNext();
    });
  }

  private scheduleNext(): void {
    if (this.disposed) return;
    this.clearTimer();
    const delay = this.failureCount > 0
      ? retryDelayMs(this.failureCount)
      : REFRESH_INTERVAL_MS;
    const timer = setTimeout(() => {
      if (this.timer !== timer) return;
      this.timer = undefined;
      this.requestUsageRefresh();
    }, delay);
    this.timer = timer;
    const unrefable = timer as unknown as { unref?: () => void } | undefined;
    if (typeof unrefable?.unref === 'function') unrefable.unref();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.usageRequestId += 1;
    this.clearTimer();
    this.subscription?.dispose();
    this.subscription = undefined;
    this.usageSubscription?.dispose();
    this.usageSubscription = undefined;
    try {
      this.item.hide?.();
    } catch {
      // Status bar cleanup must not interrupt extension disposal.
    }
  }
}
