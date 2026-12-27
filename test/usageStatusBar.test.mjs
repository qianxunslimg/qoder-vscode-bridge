import assert from 'node:assert/strict';
import test from 'node:test';

import '../scripts/vscode-mock-require.cjs';

const { QoderUsageStatusBar } = await import('../out/usageStatusBar.js');

function fixture(initial = { turnCount: 0, totalCredits: 0 }) {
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
  const source = {
    getCreditsSnapshot() { return snapshot; },
    onDidChangeCredits(fn) {
      listener = fn;
      return { dispose() { disposed = true; } };
    },
    getCreditSourceDescription() { return 'test-source'; },
  };
  const bar = new QoderUsageStatusBar(item, source);
  return {
    item,
    bar,
    setSnapshot(next, emit = true) {
      snapshot = { ...next };
      if (emit) listener?.();
    },
    get listener() { return listener; },
    get unsubscribed() { return disposed; },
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
