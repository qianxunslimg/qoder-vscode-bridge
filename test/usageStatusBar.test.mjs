import assert from 'node:assert/strict';
import test from 'node:test';

import '../scripts/vscode-mock-require.cjs';

const { QoderUsageStatusBar } = await import('../out/usageStatusBar.js');

function fixture(initial = { turnCount: 0, totalCredits: 0 }, options = {}) {
  const item = {
    text: '',
    tooltip: '',
    command: '',
    shown: 0,
    hidden: 0,
    show() { this.shown += 1; },
    hide() { this.hidden += 1; },
  };
  let snapshot = { ...initial };
  let listener;
  let disposed = false;
  let usage;
  let usageListener;
  let usageDisposed = false;
  let usageRefreshes = 0;
  const refreshUsage = options.refreshUsage;
  const source = {
    getCreditsSnapshot() { return snapshot; },
    onDidChangeCredits(fn) {
      listener = fn;
      return { dispose() { disposed = true; } };
    },
    getCreditSourceDescription() { return 'test-source'; },
    getUsageSnapshot() { return usage; },
    onDidChangeUsage(fn) {
      usageListener = fn;
      return { dispose() { usageDisposed = true; } };
    },
    refreshUsage() {
      usageRefreshes += 1;
      return refreshUsage ? refreshUsage() : Promise.resolve();
    },
  };
  const bar = new QoderUsageStatusBar(item, source);
  return {
    item,
    bar,
    setSnapshot(next, emit = true) {
      snapshot = { ...next };
      if (emit) listener?.();
    },
    setUsage(next, emit = true) {
      usage = next;
      if (emit) usageListener?.();
    },
    get listener() { return listener; },
    get usageListener() { return usageListener; },
    get unsubscribed() { return disposed; },
    get usageUnsubscribed() { return usageDisposed; },
    get usageRefreshes() { return usageRefreshes; },
  };
}

test('shows an honest empty state before any credits arrive', () => {
  const f = fixture();
  try {
    f.bar.start();
    assert.equal(f.item.text, 'Qoder --');
    assert.match(f.item.tooltip, /尚无 qodercli result\.total_credits 记录/);
    assert.match(f.item.tooltip, /本地会话遥测/);
    assert.match(f.item.tooltip, /不等同于组织配额/);
    assert.equal(f.item.command, 'qoderBridge.openControlCenter');
    assert.equal(f.item.shown, 1);
  } finally {
    f.bar.dispose();
  }
});

test('shows cumulative local credits with thousands separators and explains scope', () => {
  const f = fixture();
  try {
    f.bar.start();
    f.setSnapshot({
      turnCount: 2,
      totalCredits: 1234567.89,
      lastCredits: 2.25,
      updatedAt: 1_700_000_000_000,
    });
    assert.equal(f.item.text, 'Qoder 1,234,567.89 credits');
    assert.match(f.item.tooltip, /累计：1,234,567\.89 credits（2 次响应）/);
    assert.match(f.item.tooltip, /最近一轮：2\.25/);
    assert.match(f.item.tooltip, /数据来源：test-source/);
    assert.match(f.item.tooltip, /更新：/);
    assert.match(f.item.tooltip, /本地会话遥测/);
    assert.match(f.item.tooltip, /不等同于组织配额或余额/);
  } finally {
    f.bar.dispose();
  }
});

test('handles missing last credits and non-finite or empty snapshots', () => {
  const f = fixture();
  try {
    f.bar.start();
    f.setSnapshot({ turnCount: 1, totalCredits: 7.5 });
    assert.equal(f.item.text, 'Qoder 7.5 credits');
    assert.match(f.item.tooltip, /最近一轮：未提供/);

    f.setSnapshot({ turnCount: 1, totalCredits: Number.NaN });
    assert.equal(f.item.text, 'Qoder --');
    assert.match(f.item.tooltip, /尚无/);

    f.setSnapshot({ turnCount: -2, totalCredits: 100 });
    assert.equal(f.item.text, 'Qoder --');
  } finally {
    f.bar.dispose();
  }
});

test('reset refreshes from the current snapshot without inventing data', () => {
  const f = fixture({ turnCount: 1, totalCredits: 3 });
  try {
    f.bar.start();
    assert.equal(f.item.text, 'Qoder 3 credits');
    f.setSnapshot({ turnCount: 0, totalCredits: 0 }, false);
    f.bar.reset();
    assert.equal(f.item.text, 'Qoder --');
    assert.ok(f.item.shown >= 2);
  } finally {
    f.bar.dispose();
  }
});

test('dispose unsubscribes and stops updating or refreshing', () => {
  const f = fixture({ turnCount: 1, totalCredits: 4 });
  f.bar.start();
  assert.equal(typeof f.listener, 'function');
  f.bar.dispose();
  assert.equal(f.unsubscribed, true);
  assert.equal(f.item.hidden, 1);
  f.setSnapshot({ turnCount: 3, totalCredits: 99 });
  f.bar.refresh();
  assert.equal(f.item.text, 'Qoder 4 credits');
  assert.equal(f.item.shown, 1);
});


const liveUsage = {
  plan: 'enterprise',
  source: 'organization',
  expiresAt: 1_893_456_000_000,
  primary: {
    used: 1502,
    total: 10000,
    remaining: 8498,
    percentage: 15.02,
    unit: 'credits',
  },
  organization: {
    used: 1502,
    total: 10000,
    remaining: 8498,
    percentage: 15.02,
    unit: 'credits',
  },
  sessionCredits: 12.5,
};

test('shows live organization quota with remaining credits and honest tooltip', () => {
  const f = fixture({ turnCount: 2, totalCredits: 12.5, lastCredits: 0.5 });
  try {
    f.bar.start();
    assert.equal(f.usageRefreshes, 1);
    f.setUsage(liveUsage);
    assert.equal(f.item.text, 'Qoder 8,498 / 10,000');
    assert.equal(f.item.command, 'qoderBridge.openControlCenter');
    assert.match(f.item.tooltip, /Qoder 配额（组织资源包）/);
    assert.match(f.item.tooltip, /已用 1,502 credits \/ 总量 10,000 credits（15\.02%），剩余 8,498 credits/);
    assert.match(f.item.tooltip, /方案：enterprise/);
    assert.match(f.item.tooltip, /到期：/);
    assert.match(f.item.tooltip, /数据来源：qodercli --sdk daemon\.get_usage_info/);
    assert.match(f.item.tooltip, /本地会话累计：12\.5 credits（2 次响应）/);
  } finally {
    f.bar.dispose();
  }
});

test('renders percentage and neutral quota fallbacks when remaining credits are absent', () => {
  const f = fixture();
  try {
    f.bar.start();
    f.setUsage({
      plan: 'enterprise',
      source: 'none',
      primary: { remaining: 2500, unit: 'credits' },
    });
    assert.equal(f.item.text, 'Qoder 2,500 credits');

    f.setUsage({
      plan: 'enterprise',
      source: 'none',
      primary: { used: 1502, total: 20000, unit: 'credits' },
    });
    assert.equal(f.item.text, 'Qoder 18,498 / 20,000');
    assert.match(f.item.tooltip, /已用 1,502 credits \/ 总量 20,000 credits（未提供），剩余 18,498 credits/);

    f.setUsage({
      plan: 'enterprise',
      source: 'none',
      primary: { used: 25000, total: 20000, unit: 'credits' },
    });
    assert.equal(f.item.text, 'Qoder 0 / 20,000');

    f.setUsage({
      plan: 'enterprise',
      source: 'none',
      primary: { percentage: 42.6, unit: 'credits' },
    });
    assert.equal(f.item.text, 'Qoder 43% 已用');
    assert.match(f.item.tooltip, /Qoder 配额（配额）/);
    assert.match(f.item.tooltip, /已用 未提供 \/ 总量 未提供（42\.6%），剩余 未提供/);

    f.setUsage({ plan: 'enterprise', source: 'none', primary: { unit: 'credits' } });
    assert.equal(f.item.text, 'Qoder 配额');
  } finally {
    f.bar.dispose();
  }
});

test('refreshUsage failures fall back to local session credits and usage events update', async () => {
  let fail = true;
  const f = fixture({ turnCount: 1, totalCredits: 3 }, {
    refreshUsage: async () => {
      if (fail) throw new Error('usage offline');
    },
  });
  try {
    f.bar.start();
    await Promise.resolve();
    assert.equal(f.item.text, 'Qoder 3 credits');
    fail = false;
    f.bar.reset();
    assert.equal(f.usageRefreshes, 2);
    f.setUsage(liveUsage, false);
    f.bar.refresh();
    assert.equal(f.item.text, 'Qoder 8,498 / 10,000');
    f.setUsage(undefined);
    assert.equal(f.item.text, 'Qoder 3 credits');
  } finally {
    f.bar.dispose();
  }
  assert.equal(f.usageUnsubscribed, true);
});

test('synchronous refreshUsage errors do not break start', () => {
  const f = fixture({ turnCount: 1, totalCredits: 2 }, {
    refreshUsage: () => { throw new Error('sync failure'); },
  });
  try {
    f.bar.start();
    assert.equal(f.item.text, 'Qoder 2 credits');
  } finally {
    f.bar.dispose();
  }
});
