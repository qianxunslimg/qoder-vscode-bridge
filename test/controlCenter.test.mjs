import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

import '../scripts/vscode-mock-require.cjs';

const { QoderControlCenter } = await import('../out/controlCenter.js');
const vscode = createRequire(import.meta.url)('vscode');

function webview(center) {
  const handlers = {};
  const sent = [];
  const elements = { app: { innerHTML: '' }, feedback: { textContent: '', hidden: true } };
  const buttons = [{ dataset: { action: 'refreshModels' }, textContent: '刷新模型目录' }];
  const html = center.html({});
  vm.runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ postMessage: (message) => sent.push(message) }),
    document: {
      getElementById: (id) => elements[id],
      querySelectorAll: () => buttons,
      querySelector: () => undefined,
      addEventListener(type, listener) { (handlers[type] ??= []).push(listener); },
    },
    window: { addEventListener(type, listener) { handlers['window:' + type] = [listener]; } },
    Intl,
  });
  return {
    elements, sent, buttons, html,
    dispatch(type, event) { handlers[type]?.forEach((listener) => listener(event)); },
  };
}

test('a context selection from the real webview script is saved to user settings', async (t) => {
  const writes = [];
  const values = {};
  t.mock.method(vscode.workspace, 'getConfiguration', () => ({
    get: (key, fallback) => values[key] ?? fallback,
    async update(key, value, scope) { values[key] = value; writes.push({ key, value, scope }); },
  }));
  const center = new QoderControlCenter({ subscriptions: [] }, {}, { async get() {} });
  const view = webview(center);
  const target = {
    dataset: { modelId: 'gmodel', modelSetting: 'contextWindow' },
    value: '200000',
    closest(selector) { return selector === '[data-model-setting]' ? this : null; },
  };
  view.dispatch('change', { target });
  await center.handleMessage(view.sent.at(-1));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].value.gmodel.contextWindow, 200000);
  assert.equal(writes[0].scope, vscode.ConfigurationTarget.Global);
});

test('model edits do not lose each other while settings writes are pending', async (t) => {
  let saved = {};
  t.mock.method(vscode.workspace, 'getConfiguration', () => ({
    get: (key, fallback) => key === 'modelOverrides' ? saved : fallback,
    async update(_key, value) { await new Promise((resolve) => setImmediate(resolve)); saved = value; },
  }));
  const center = new QoderControlCenter({ subscriptions: [] }, {}, {});
  await Promise.all([
    center.handleMessage({ type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: 200000 }),
    center.handleMessage({ type: 'setModelSetting', modelId: 'gmodel', key: 'reasoningEffort', value: 'max' }),
  ]);
  assert.deepEqual(saved.gmodel, { contextWindow: 200000, reasoningEffort: 'max' });
});

test('configured PAT alone is not displayed as a verified connection', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  view.dispatch('window:message', { data: { type: 'state', state: {
    patConfigured: true, loadedFromQoder: false, models: [], config: {}, usageStatus: 'error',
  } } });
  assert.doesNotMatch(view.elements.app.innerHTML, /已连接/);
  assert.match(view.elements.app.innerHTML, /未验证|连接失败|PAT 已配置/);
});

test('the main page keeps account and usage controls without exposing runtime switches', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  view.dispatch('window:message', { data: { type: 'state', state: {
    patConfigured: true, loadedFromQoder: true, catalogStatus: 'loaded',
    extensionVersion: '1.0.6', models: [{ id: 'a', name: 'A' }],
    config: { nativeToolLoop: true }, usageStatus: 'loaded',
    usage: { source: 'organization', plan: 'enterprise', primary: { total: 10_000, used: 1_502, remaining: 8_498, unit: 'credits', percentage: 15.02 } },
  } } });
  const markup = view.elements.app.innerHTML;
  assert.match(markup, /账号/);
  assert.match(markup, /已验证/);
  assert.match(markup, /组织资源包/);
  assert.match(markup, /1,502/);
  assert.match(markup, /模型目录/);
  assert.doesNotMatch(markup, /data-setting=|最大轮数|工具超时|模型无响应|活动摘要|调试日志/);
  assert.doesNotMatch(markup, /1\.0\.6/);
  assert.doesNotMatch(view.html, /data-action="openLog"|打开日志/);
  assert.match(view.html, /高级设置/);
});

test('warns visibly when the existing native-tool setting is disabled', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  view.dispatch('window:message', { data: { type: 'state', state: {
    patConfigured: true, loadedFromQoder: true, catalogStatus: 'loaded', models: [],
    config: { nativeToolLoop: false }, usageStatus: 'not-loaded',
  } } });
  assert.match(view.elements.app.innerHTML, /工具调用已关闭/);
});

test('clears old account data immediately when credentials change outside the panel', async () => {
  const states = [];
  const stateRead = deferred();
  const center = new QoderControlCenter({}, {}, { async get() { return undefined; } });
  center.panel = { webview: { async postMessage(message) { if (message.type === 'state') states.push(message.state); } } };
  center.latestState = {
    patConfigured: true, loadedFromQoder: true, catalogStatus: 'loaded', models: [{ id: 'old' }],
    usageStatus: 'loaded', usage: { primary: { total: 100, used: 50 } }, usageUpdatedAt: 123,
  };
  center.state = () => stateRead.promise;
  center.accountChanged();
  assert.equal(center.latestState.usage, undefined);
  assert.equal(center.latestState.usageUpdatedAt, undefined);
  assert.deepEqual(center.latestState.models, []);
  assert.equal(center.latestState.patConfigured, false);
  stateRead.resolve({ patConfigured: false, loadedFromQoder: false, models: [], usageStatus: 'not-loaded' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(states.every((state) => state.usage === undefined));
  center.panel = undefined;
});

test('catalog refresh gives immediate feedback in the webview', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  const button = view.buttons[0];
  button.closest = () => button;
  view.dispatch('click', { target: button, preventDefault() {} });
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /刷新中/);
  assert.equal(view.sent.at(-1).type, 'refreshModels');
});

test('a failed catalog refresh becomes retryable and preserves the usage panel', async () => {
  const states = [];
  let available = false;
  const center = new QoderControlCenter({}, { async refreshModels() {} }, {});
  center.panel = { webview: { async postMessage(message) { states.push(message.state); } } };
  const usage = { primary: { remaining: 70 } };
  center.latestState = { models: [], usageStatus: 'loaded', usage };
  center.state = async () => ({
    models: [], loadedFromQoder: available, patConfigured: true, workspace: '/workspace',
    usageStatus: 'not-loaded',
  });
  await center.handleMessage({ type: 'refreshModels' });
  assert.equal(states[0].catalogStatus, 'loading');
  assert.equal(states.at(-1).catalogStatus, 'error');
  assert.equal(states.at(-1).usage, usage);
  available = true;
  await center.handleMessage({ type: 'refreshModels' });
  assert.equal(states.at(-1).catalogStatus, 'loaded');
  assert.equal(states.at(-1).usage, usage);
});

test('settings write errors are shown without removing the page', async (t) => {
  t.mock.method(vscode.workspace, 'getConfiguration', () => ({
    get: (_key, fallback) => fallback,
    async update() { throw new Error('read-only settings'); },
  }));
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  view.elements.app.innerHTML = 'existing settings';
  center.panel = { webview: { async postMessage(message) { view.dispatch('window:message', { data: message }); } } };
  await center.handleMessage({ type: 'setSetting', key: 'maxTurns', value: 40 });
  assert.match(view.elements.feedback.textContent, /保存失败.*read-only settings/);
  assert.equal(view.elements.app.innerHTML, 'existing settings');
});

test('closing the panel while a state read fails does not post to a disposed webview', async () => {
  const pending = deferred();
  const center = new QoderControlCenter({}, {}, {});
  let posts = 0;
  center.panel = { webview: { async postMessage() { posts++; } }, dispose() {} };
  center.state = () => pending.promise;
  const request = center.sendState(false);
  center.dispose();
  pending.reject(new Error('state unavailable'));
  await request;
  assert.equal(posts, 0);
});

test('model inactivity timeout is independently bounded in the control center', () => {
  const center = new QoderControlCenter(
    { subscriptions: [] },
    {},
    { async get() { return undefined; } },
  );
  assert.equal(center.normalizeSetting('sdkIdleTimeoutMs', 1), 30_000);
  assert.equal(center.normalizeSetting('sdkIdleTimeoutMs', 5_000_000), 1_800_000);
  assert.equal(center.normalizeSetting('sdkIdleTimeoutMs', 'invalid'), undefined);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test('usage is shown before a slower model catalog refresh finishes', async () => {
  const catalog = deferred();
  const usage = deferred();
  const states = [];
  const provider = {
    fetchUsage() { return usage.promise; },
  };
  const center = new QoderControlCenter(
    { subscriptions: [] },
    provider,
    { async get() { return 'test-token'; } },
  );
  center.panel = {
    webview: {
      async postMessage(message) {
        if (message.type === 'state') {
          states.push(message.state);
        }
      },
    },
  };
  center.latestState = {
    models: [{ id: 'old' }],
    usageStatus: 'not-loaded',
  };
  center.state = () => catalog.promise;

  const request = center.sendStateWithUsage({
    refreshCatalog: true,
    forceUsage: false,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(states.at(-1).usageStatus, 'loading');

  usage.resolve({
    userType: 'enterprise',
    orgResourcePackage: { cap: 100, remaining: 70 },
  });
  await request;
  assert.equal(states.at(-1).usageStatus, 'loaded');
  assert.equal(states.at(-1).usage.primary.remaining, 70);
  assert.equal(states.at(-1).models[0].id, 'old');

  catalog.resolve({ models: [{ id: 'new' }], usageStatus: 'not-loaded' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(states.at(-1).models[0].id, 'new');
  assert.equal(states.at(-1).usageStatus, 'loaded');
  assert.equal(states.at(-1).usage.primary.remaining, 70);
});

test('an older usage request cannot overwrite a newer refresh', async () => {
  const catalog = deferred();
  const usages = [deferred(), deferred()];
  const states = [];
  let catalogIndex = 0;
  let usageIndex = 0;
  const center = new QoderControlCenter(
    { subscriptions: [] },
    { fetchUsage() { return usages[usageIndex++].promise; } },
    { async get() { return 'test-token'; } },
  );
  center.panel = {
    webview: {
      async postMessage(message) {
        if (message.type === 'state') states.push(message.state);
      },
    },
  };
  center.latestState = { models: [], usageStatus: 'not-loaded' };
  center.state = () => { catalogIndex++; return catalog.promise; };

  const older = center.sendStateWithUsage({ refreshCatalog: true, forceUsage: false });
  await new Promise((resolve) => setImmediate(resolve));
  const newer = center.sendStateWithUsage({ refreshCatalog: false, forceUsage: true });
  await new Promise((resolve) => setImmediate(resolve));

  usages[1].resolve({ userType: 'plus', userQuota: { total: 100, remaining: 25 } });
  await newer;
  catalog.resolve({ models: [{ id: 'new' }], usageStatus: 'not-loaded', loadedFromQoder: true });
  await new Promise((resolve) => setImmediate(resolve));

  usages[0].resolve({ userType: 'plus', userQuota: { total: 100, remaining: 90 } });
  await older;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(states.at(-1).models[0].id, 'new');
  assert.equal(states.at(-1).usage.primary.remaining, 25);
  assert.equal(catalogIndex, 1, 'a usage-only refresh must not restart the catalog request');
});

test('webview CSP locks down base-uri and form-action', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  assert.match(view.html, /base-uri 'none'/);
  assert.match(view.html, /form-action 'none'/);
});

test('escapes model and usage values rendered into the webview', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  view.dispatch('window:message', { data: { type: 'state', state: {
    patConfigured: true, loadedFromQoder: true, catalogStatus: 'loaded',
    models: [{
      id: 'x"<script>',
      name: '<img onerror=x>',
      maxContextWindow: 1_000_000,
      maxOutputTokens: 1_000,
      isFree: true,
    }],
    config: { nativeToolLoop: true }, usageStatus: 'loaded',
    usage: {
      source: 'personal', plan: 'p<script>',
      primary: { total: 100, used: 50, remaining: 50, unit: '<b>u</b>', percentage: 50 },
    },
  } } });
  const markup = view.elements.app.innerHTML;
  assert.doesNotMatch(markup, /<script>/i);
  assert.doesNotMatch(markup, /<img onerror=x>/);
  assert.doesNotMatch(markup, /<b>u<\/b>/);
  assert.match(markup, /&lt;img onerror=x&gt;/);
  assert.match(markup, /&lt;b&gt;u&lt;\/b&gt;/);
  assert.match(markup, /p&lt;script&gt;/);
});

test('renders an accessible usage progress bar', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  view.dispatch('window:message', { data: { type: 'state', state: {
    patConfigured: true, loadedFromQoder: true, catalogStatus: 'loaded',
    models: [], config: { nativeToolLoop: true }, usageStatus: 'loaded',
    usage: {
      source: 'organization', plan: 'enterprise',
      primary: { total: 10_000, used: 1_502, remaining: 8_498, unit: 'credits', percentage: 15.02 },
    },
  } } });
  const markup = view.elements.app.innerHTML;
  assert.match(markup, /role="progressbar"/);
  assert.match(markup, /aria-valuemin="0"/);
  assert.match(markup, /aria-valuemax="100"/);
  assert.match(markup, /aria-valuenow="15\.02"/);
  assert.match(markup, /aria-label="Qoder 用量使用进度"/);
});

test('displays a zero price factor as free without mislabeling a positive factor', () => {
  const center = new QoderControlCenter({}, {}, {});
  const view = webview(center);
  view.dispatch('window:message', { data: { type: 'state', state: {
    patConfigured: true, loadedFromQoder: true, catalogStatus: 'loaded',
    models: [
      { id: 'free', name: 'Free', priceFactor: 0 },
      { id: 'paid', name: 'Paid', isFree: true, priceFactor: 0.5 },
    ],
    config: { nativeToolLoop: true }, usageStatus: 'not-loaded',
  } } });
  const markup = view.elements.app.innerHTML;
  assert.match(markup, /免费（Qoder目录）/);
  assert.match(markup, /0\.5x/);
});

test('ignores malformed webview messages without throwing', async () => {
  const center = new QoderControlCenter({}, {}, {});
  await center.handleMessage(null);
  await center.handleMessage('setSetting');
  await center.handleMessage([]);
  await center.handleMessage({ type: 42 });
  await center.handleMessage({ type: 'setSetting', key: 123, value: 'x' });
  await center.handleMessage({ type: 'setModelSetting', modelId: null, key: 'contextWindow', value: 1 });
});

test('rejects a context window outside the selected model whitelist', async (t) => {
  const writes = [];
  const values = {};
  t.mock.method(vscode.workspace, 'getConfiguration', () => ({
    get: (key, fallback) => values[key] ?? fallback,
    async update(key, value, scope) { values[key] = value; writes.push({ key, value, scope }); },
  }));
  const provider = {
    async getCatalogSnapshot() {
      return {
        models: [{ id: 'gmodel', availableContextWindows: [200_000, 1_000_000] }],
        loadedFromQoder: true,
        refreshedAt: Date.now(),
      };
    },
  };
  const center = new QoderControlCenter({ subscriptions: [] }, provider, { async get() {} });
  await center.handleMessage({
    type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: 300_000,
  });
  assert.equal(writes.length, 0);
  await center.handleMessage({
    type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: 200_000,
  });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].value.gmodel.contextWindow, 200_000);
});
