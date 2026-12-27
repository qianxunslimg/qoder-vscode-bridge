import type * as vscode from 'vscode';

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

export class QoderUsageStatusBar implements vscode.Disposable {
  private subscription?: vscode.Disposable;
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
    this.refresh();
  }

  public reset(): void {
    this.refresh();
  }

  public refresh(): void {
    if (this.disposed) return;
    const snapshot = this.source.getCreditsSnapshot();
    const turnCount = Math.max(0, Math.floor(snapshot.turnCount || 0));
    const hasCredits = turnCount > 0 && Number.isFinite(snapshot.totalCredits);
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

  public dispose(): void {
    this.disposed = true;
    this.subscription?.dispose();
    this.subscription = undefined;
    try {
      this.item.hide?.();
    } catch {
      // Status bar cleanup must not interrupt extension disposal.
    }
  }
}
