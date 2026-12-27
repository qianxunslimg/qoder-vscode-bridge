import assert from 'node:assert/strict';
import test from 'node:test';

import '../scripts/vscode-mock-require.cjs';

const { QoderUsageStatusBar } = await import('../out/usageStatusBar.js');

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fixture() {
  const item = { text: '', tooltip: '', command: '', show() {} };
  let pat = 'token-a';
  let cwd = '/workspace';
  let cached;
  let listener;
  let fetch = async () => ({ userType: 'enterprise', orgResourcePackage: { cap: 10_000, remaining: 8_498 } });
  const provider = {
    onDidChangeUsage(fn) { listener = fn; return { dispose() { listener = undefined; } }; },
    async fetchUsage(token, folder) {
      const usage = await fetch(token, folder);
      cached = { key: token + folder, usage, fetchedAt: 1_700_000_000_000 };
      return usage;
    },
    getCachedUsage(token, folder) { return cached?.key === token + folder ? cached : undefined; },
  };
  const bar = new QoderUsageStatusBar(item, provider, { async get() { return pat; } }, () => cwd);
  return {
    item, bar, provider,
    setPat(value) { pat = value; },
    setCwd(value) { cwd = value; },
    setFetch(value) { fetch = value; },
    publish(usage) { cached = { key: pat + cwd, usage, fetchedAt: 1_700_000_000_000 }; listener?.(); },
  };
}

test('shows organization used / total and explains the scope in the tooltip', async () => {
  const f = fixture();
  try {
    await f.bar.refresh();
    assert.equal(f.item.text, 'Qoder 1,502 / 10,000');
    assert.match(f.item.tooltip, /组织资源包/);
    assert.match(f.item.tooltip, /剩余.*8,498/);
    assert.match(f.item.tooltip, /更新/);
    assert.equal(f.item.command, 'qoderBridge.openControlCenter');
  } finally { f.bar.dispose(); }
});

test('shows an unknown state instead of inventing a zero balance', async () => {
  const f = fixture();
  try {
    f.setFetch(async () => ({ userType: 'enterprise', orgResourcePackage: { cap: 0, remaining: 0 } }));
    await f.bar.refresh();
    assert.equal(f.item.text, 'Qoder --');
    assert.doesNotMatch(f.item.tooltip, /剩余.*0/);
  } finally { f.bar.dispose(); }
});

test('retains the last result but marks it stale when refresh fails', async () => {
  const f = fixture();
  try {
    await f.bar.refresh();
    f.setFetch(async () => { throw new Error('offline'); });
    await f.bar.refresh();
    assert.equal(f.item.text, 'Qoder 1,502 / 10,000');
    assert.match(f.item.tooltip, /失败|不可用/);
    assert.match(f.item.tooltip, /上次/);
  } finally { f.bar.dispose(); }
});

test('refreshes the status when another view receives newer usage', async () => {
  const f = fixture();
  try {
    await f.bar.refresh();
    f.setFetch(async () => ({ userType: 'enterprise', orgResourcePackage: { cap: 10_000, remaining: 8_000 } }));
    f.publish({ userType: 'enterprise', orgResourcePackage: { cap: 10_000, remaining: 8_000 } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.item.text, 'Qoder 2,000 / 10,000');
  } finally { f.bar.dispose(); }
});

test('a usage event during the initial request updates the bar without re-fetching the network', async () => {
  let listener, cached, network = 0;
  const usage = { userType: 'enterprise', orgResourcePackage: { cap: 100, remaining: 60 } };
  const provider = {
    onDidChangeUsage(fn) { listener = fn; return { dispose() {} }; },
    async fetchUsage() {
      if (cached) return cached.usage;
      network++;
      cached = { usage, fetchedAt: 1_700_000_000_000 };
      listener();
      return usage;
    },
    getCachedUsage() { return cached; },
  };
  const item = { text: '', tooltip: '', show() {} };
  const bar = new QoderUsageStatusBar(item, provider, { async get() { return 'test'; } }, () => '/workspace');
  try {
    await bar.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(item.text, 'Qoder 40 / 100');
    assert.equal(network, 1);
  } finally { bar.dispose(); }
});

test('clears the old account immediately and rejects an in-flight stale response', async () => {
  const f = fixture();
  const old = deferred();
  try {
    await f.bar.refresh();
    f.setFetch((token) => token === 'token-a' ? old.promise : Promise.resolve({
      userType: 'enterprise', orgResourcePackage: { cap: 2_000, remaining: 1_900 },
    }));
    const previous = f.bar.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    f.setPat('token-b');
    const replacement = f.bar.reset();
    assert.equal(f.item.text, 'Qoder --');
    await replacement;
    old.resolve({ userType: 'enterprise', orgResourcePackage: { cap: 10_000, remaining: 8_498 } });
    await previous;
    assert.equal(f.item.text, 'Qoder 100 / 2,000');
  } finally { f.bar.dispose(); }
});

test('does not issue usage requests without an account or a workspace', async () => {
  const f = fixture();
  let calls = 0;
  try {
    f.setFetch(async () => { calls++; return null; });
    f.setPat(undefined);
    await f.bar.reset();
    assert.match(f.item.tooltip, /PAT/);
    f.setPat('token-a');
    f.setCwd(undefined);
    await f.bar.reset();
    assert.match(f.item.tooltip, /工作区/);
    assert.equal(calls, 0);
  } finally { f.bar.dispose(); }
});

test('ignores a late response after disposal', async () => {
  const f = fixture();
  const pending = deferred();
  f.setFetch(() => pending.promise);
  const request = f.bar.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  f.bar.dispose();
  pending.resolve({ userType: 'enterprise', orgResourcePackage: { cap: 100, remaining: 20 } });
  await request;
  assert.equal(f.item.text, 'Qoder --');
});

test('hashes the token identity and aborts the in-flight request on dispose', async () => {
  let signal;
  const pending = deferred();
  const provider = {
    onDidChangeUsage() { return { dispose() {} }; },
    fetchUsage(_token, _cwd, options) { signal = options?.signal; return pending.promise; },
    getCachedUsage() { return undefined; },
  };
  const bar = new QoderUsageStatusBar(
    { text: '', tooltip: '', show() {} },
    provider,
    { async get() { return 'token-a'; } },
    () => '/workspace',
  );
  try {
    bar.start();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(typeof bar.identity, 'string');
    assert.equal(bar.identity.includes('token-a'), false);
    assert.match(bar.identity, /[0-9a-f]{64}$/);
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    bar.dispose();
    assert.equal(signal.aborted, true);
    pending.resolve(null);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    bar.dispose();
  }
});

test('backs off exponentially on consecutive errors and resets after success', async () => {
  const previousSetTimeout = globalThis.setTimeout;
  const previousClearTimeout = globalThis.clearTimeout;
  const delays = [];
  globalThis.setTimeout = (_fn, delay) => {
    delays.push(delay);
    return { delay };
  };
  globalThis.clearTimeout = () => {};
  let fail = true;
  const provider = {
    onDidChangeUsage() { return { dispose() {} }; },
    async fetchUsage() {
      if (fail) throw new Error('offline');
      return { userType: 'enterprise', orgResourcePackage: { cap: 100, remaining: 50 } };
    },
    getCachedUsage() { return undefined; },
  };
  const bar = new QoderUsageStatusBar(
    { text: '', tooltip: '', show() {} },
    provider,
    { async get() { return 'token-a'; } },
    () => '/workspace',
  );
  const waitForDelayCount = async (count) => {
    for (let attempt = 0; attempt < 50 && delays.length < count; attempt++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(delays.length, count);
  };
  try {
    bar.start();
    await waitForDelayCount(1);
    assert.ok(delays[0] >= 60_000 && delays[0] < 66_000, `delay ${delays[0]}`);
    await bar.refresh();
    await waitForDelayCount(2);
    assert.ok(delays[1] >= 120_000 && delays[1] < 132_000, `delay ${delays[1]}`);
    await bar.refresh();
    await waitForDelayCount(3);
    assert.ok(delays[2] >= 240_000 && delays[2] < 264_000, `delay ${delays[2]}`);
    await bar.refresh();
    await waitForDelayCount(4);
    assert.ok(delays[3] >= 600_000 && delays[3] < 660_000, `delay ${delays[3]}`);
    await bar.refresh();
    await waitForDelayCount(5);
    assert.ok(delays[4] >= 600_000 && delays[4] < 660_000, `delay ${delays[4]}`);
    fail = false;
    await bar.refresh();
    await waitForDelayCount(6);
    assert.equal(delays[5], 300_000);
  } finally {
    bar.dispose();
    globalThis.setTimeout = previousSetTimeout;
    globalThis.clearTimeout = previousClearTimeout;
  }
});
