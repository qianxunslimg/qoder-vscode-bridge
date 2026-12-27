import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import '../scripts/vscode-mock-require.cjs';

const require = createRequire(import.meta.url);
const vscode = require('vscode');
const { QoderControlCenter, maskEmail, escapeHtml } = await import('../out/controlCenter.js');

const liveModel = {
  id: 'gmodel',
  name: 'GLM-5.3',
  description: 'General reasoning model',
  detail: 'Qoder · 0.8x · max 1M · reasoning',
  maxInputTokens: 180_000,
  maxOutputTokens: 8_192,
  maxContextWindow: 1_000_000,
  defaultContextWindow: 200_000,
  availableContextWindows: [200_000, 400_000, 1_000_000],
  imageInput: true,
  isDefault: false,
  isFree: false,
  isReasoning: true,
  efforts: ['high', 'low', 'max'],
  defaultEffort: 'high',
  supportsDisabled: true,
  priceFactor: 0.8,
  tags: ['reasoning'],
};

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

const accountFixture = {
  loggedIn: true,
  version: '1.1.109',
  authSource: 'local',
  accountType: 'enterprise',
  loginMethod: 'browser',
  userType: 'enterprise',
  email: 'alice.smith@example.com',
};

function makeProvider(overrides = {}) {
  const calls = {
    refreshModels: 0,
    fetchUsage: 0,
    notify: 0,
    catalog: 0,
  };
  const snapshot = {
    models: [liveModel],
    loadedFromQoder: true,
    refreshedAt: 100,
  };
  const provider = {
    calls,
    async getCatalogSnapshot(options) {
      calls.catalog += 1;
      if (overrides.getCatalogSnapshot) return overrides.getCatalogSnapshot(options);
      return snapshot;
    },
    async refreshModels() {
      calls.refreshModels += 1;
      if (overrides.refreshModels) return overrides.refreshModels();
      return true;
    },
    async getProbeInfo(force) {
      if (overrides.getProbeInfo) return overrides.getProbeInfo(force);
      return { cliPath: '/usr/local/bin/qodercli', version: '1.1.109', helpAvailable: true };
    },
    async getCliStatus(force, options) {
      if (overrides.getCliStatus) return overrides.getCliStatus(force, options);
      return { ...accountFixture };
    },
    async fetchUsageSnapshot(options) {
      calls.fetchUsage += 1;
      calls.lastFetchUsageOptions = options;
      if (overrides.fetchUsageSnapshot) return overrides.fetchUsageSnapshot(options);
      return liveUsage;
    },
    getUsageSnapshot() {
      return overrides.usage;
    },
    getCreditsSnapshot() {
      return overrides.credits ?? { turnCount: 2, totalCredits: 12.5, lastCredits: 0.5 };
    },
    notifyConfigurationChanged() {
      calls.notify += 1;
      overrides.onNotify?.();
    },
  };
  return provider;
}

function createTokenStore(value) {
  let current = value;
  return {
    async get() { return current; },
    set(next) { current = next; },
  };
}

function createHarness(options = {}) {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const previousGetConfiguration = vscode.workspace.getConfiguration;
  const panels = [];
  const messages = [];
  const writes = [];
  const executed = [];
  let values = { ...(options.config ?? {}) };
  let updateHook;

  vscode.workspace.getConfiguration = () => ({
    get(key, fallback) {
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : fallback;
    },
    async update(key, value, scope) {
      if (updateHook) await updateHook(key, value, scope);
      writes.push({ key, value, scope });
      values = { ...values, [key]: value };
    },
  });
  vscode.commands = {
    async executeCommand(...args) {
      executed.push(args);
    },
  };
  vscode.window = {
    createWebviewPanel(viewType, title, column, panelOptions) {
      let disposeListener;
      let messageListener;
      const panel = {
        title,
        viewType,
        column,
        panelOptions,
        iconPath: undefined,
        revealCalls: [],
        disposed: false,
        webview: {
          html: '',
          async postMessage(message) {
            messages.push(message);
            return true;
          },
          onDidReceiveMessage(listener) {
            messageListener = listener;
            return { dispose() {} };
          },
        },
        reveal(showColumn) {
          this.revealCalls.push(showColumn);
        },
        onDidDispose(listener) {
          disposeListener = listener;
          return { dispose() {} };
        },
        dispose() {
          this.disposed = true;
          disposeListener?.();
        },
        send(message) {
          messageListener?.(message);
        },
        get hasMessageListener() {
          return typeof messageListener === 'function';
        },
      };
      panels.push(panel);
      return panel;
    },
  };

  const provider = makeProvider(options.provider);
  const tokenStore = createTokenStore(options.token);
  const center = new QoderControlCenter(
    { subscriptions: [], extensionUri: undefined },
    provider,
    tokenStore,
    options.centerOptions,
  );

  return {
    center,
    provider,
    panel: () => panels.at(-1),
    panels,
    messages,
    writes,
    executed,
    stateMessages: () => messages.filter((message) => message?.type === 'state').map((message) => message.state),
    latestState: () => {
      const states = messages.filter((message) => message?.type === 'state');
      return states.at(-1)?.state;
    },
    setUpdateHook(hook) { updateHook = hook; },
    setConfig(patch) { values = { ...values, ...patch }; },
    restore() {
      vscode.window = previousWindow;
      vscode.commands = previousCommands;
      vscode.workspace.getConfiguration = previousGetConfiguration;
    },
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const flush = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('maskEmail and escapeHtml never expose raw addresses or markup', () => {
  assert.equal(maskEmail('alice.smith@example.com'), 'al***@example.com');
  assert.equal(maskEmail('a@b.com'), 'a***@b.com');
  assert.equal(maskEmail('abcdef'), 'ab***');
  assert.equal(maskEmail('ab'), '***');
  assert.equal(maskEmail('   '), undefined);
  assert.equal(maskEmail(undefined), undefined);
  assert.equal(
    escapeHtml(`<script a="x" b='y'>&</script>`),
    '&lt;script a=&quot;x&quot; b=&#39;y&#39;&gt;&amp;&lt;/script&gt;',
  );
});

test('renders the restored Webview with strict CSP, nonce scripts, and accessible controls', () => {
  const harness = createHarness();
  try {
    const html = harness.center.html();
    const inlineScript = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(inlineScript, 'missing inline Webview script');
    assert.doesNotThrow(
      () => new Function(inlineScript),
      'inline Webview script must parse without syntax errors',
    );
    assert.ok(inlineScript.includes('data-action="retryState"'));
    const cspMatch = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    assert.ok(cspMatch);
    const csp = cspMatch[1];
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /style-src 'unsafe-inline'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.equal(csp.includes('unsafe-eval'), false);
    assert.equal(csp.includes("script-src 'unsafe-inline'"), false);
    const nonceMatch = csp.match(/script-src 'nonce-([^']+)'/);
    assert.ok(nonceMatch);
    assert.ok(html.includes(`<script nonce="${nonceMatch[1]}">`));
    assert.ok(html.includes('acquireVsCodeApi()'));

    const detailsTagSource = html.match(/'<details[^']*'/)?.[0];
    assert.ok(detailsTagSource, 'missing <details> tag source');
    assert.equal(/\sopen\b/.test(detailsTagSource), false, '<details> must be collapsed by default');
    assert.ok(html.includes('let settingsOpen = false;'));

    for (const marker of [
      'Qoder 设置',
      '全局设置',
      '高级设置（排障 / 超时）',
      '点击展开 · qoderBridge.*',
      '<summary class="settings-summary"',
      'data-action="openSettings"',
      '<button type="button" data-action="openSettings">在设置中打开</button>',
      'settingsDetails.open = settingsOpen;',
      "settingsDetails.addEventListener('toggle'",
      "settingCheckbox('nativeToolLoop'",
      "settingCheckbox('includePartialMessages'",
      "settingCheckbox('debugLogging'",
      "settingNumber('nativeToolResultTimeoutMs'",
      "settingNumber('sdkIdleTimeoutMs'",
      "settingNumber('maxNativeTools'",
      "settingNumber('maxInlineReferenceChars'",
      'event.stopPropagation();',
      'data-model-setting="contextWindow"',
      'data-model-setting="reasoningEffort"',
      'data-action="resetModel"',
      'data-action="refreshModels"',
      'data-action="refreshUsage"',
      'role="progressbar"',
      'aria-valuenow',
      'aria-label="搜索模型名称或 ID"',
      '本地会话 credits',
      'result.total_credits',
      '默认（最大）',
      'const maxReasoningEffort =',
      "const defaultEffort = maxReasoningEffort(efforts) ?? fallbackDefaultEffort;",
      "const selectedEffort = model.override?.reasoningEffort ?? defaultEffort ?? 'auto';",
    ]) {
      assert.ok(html.includes(marker), `missing Webview marker: ${marker}`);
    }
    assert.equal(html.includes('onerror='), false);

    const secondHtml = harness.center.html();
    const secondNonce = secondHtml.match(/script-src 'nonce-([^']+)'/)?.[1];
    assert.ok(secondNonce);
    assert.notEqual(secondNonce, nonceMatch[1]);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

function renderWebview(state) {
  const harness = createHarness();
  try {
    const html = harness.center.html();
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
    const app = {};
    const document = {
      getElementById: (id) => id === 'app' ? app : null,
      querySelectorAll: () => [],
      addEventListener() {},
    };
    let onMessage;
    const window = { addEventListener(type, listener) { if (type === 'message') onMessage = listener; } };
    new Function('acquireVsCodeApi', 'document', 'window', script)(() => ({ postMessage() {} }), document, window);
    onMessage({ data: { type: 'state', state } });
    const body = html.match(/<body>([\s\S]*?)<\/main>/)[1].replace(/<div id="app">[\s\S]*<\/div>/, () => app.innerHTML);
    const list = body.match(/<div class="auth-list">([\s\S]*?)<\/div><\/section>/)[1];
    const rows = list.match(/<article class="auth-row[^>]*>[\s\S]*?<\/article>/g) ?? [];
    assert.equal(rows.length, 2);
    const [local, pat] = rows;
    assert.match(local, /aria-label="方式一 · 本地 qodercli".*<h3>本地 qodercli<\/h3>/);
    assert.match(pat, /aria-label="方式二 · Personal Access Token".*<h3>PAT 令牌<\/h3>/);
    assert.doesNotMatch(list, /auth-card|auth-grid|<p\b|<dl\b|登录状态/);
    assert.doesNotMatch(local, /auth-row-actions|data-action=/);
    assert.match(pat, /class="auth-row-actions"/);
    return { body, local, pat };
  } finally {
    harness.center.dispose();
    harness.restore();
  }
}

test('highlights local qodercli and shows masked account details on one line', () => {
  const { body, local, pat } = renderWebview({
    patConfigured: false,
    loadedFromQoder: true,
    account: { ...accountFixture, cliVersion: '1.1.109', cliPath: '/bin/"cli"', emailMasked: maskEmail(accountFixture.email) },
  });
  assert.match(body, /class="dot good"><\/span>当前生效：本地 qodercli · 已验证/);
  assert.match(local, /class="auth-row active".*class="auth-dot good"/);
  assert.match(local, /class="auth-badge active">当前使用/);
  assert.match(local, /class="auth-row-sub"><span title="\/bin\/&quot;cli&quot;">1\.1\.109<\/span> · browser · enterprise · al\*\*\*@example\.com<\/div>/);
  assert.doesNotMatch(local, /alice\.smith|账号类型|认证来源|已登录/);
  assert.match(pat, /class="auth-row".*class="auth-dot"/);
  assert.match(pat, /class="auth-badge">未配置/);
  assert.match(pat, /可选覆盖，优先于本地登录（适用于 SSH \/ 无浏览器环境）/);
  assert.match(pat, /class="primary" data-action="setPat">配置 PAT/);
  assert.doesNotMatch(body, /data-action="clearPat"/);
});

test('highlights PAT over local login and omits missing local details', () => {
  const { body, local, pat } = renderWebview({
    patConfigured: true, loadedFromQoder: true,
    account: { loggedIn: true, cliPath: '/bin/cli', loginMethod: '<browser>', emailMasked: 'a***@example.com' },
  });
  assert.match(body, /当前生效：PAT · 已验证/);
  assert.match(local, /class="auth-row".*class="auth-dot"/);
  assert.match(local, /class="auth-badge">被 PAT 覆盖/);
  assert.match(local, /class="auth-row-sub">&lt;browser&gt; · a\*\*\*@example\.com<\/div>/);
  assert.doesNotMatch(local, /已登录|已检测到 PAT|当前身份信息|清除 PAT/);
  assert.match(pat, /class="auth-row active".*class="auth-dot good"/);
  assert.match(pat, /class="auth-badge active">当前使用 · 覆盖本地/);
  assert.match(pat, /已存 SecretStorage · 清除后自动回退本地登录/);
  assert.match(pat, /<button data-action="setPat">更换 PAT/);
  assert.match(pat, /class="danger" data-action="clearPat">清除 PAT/);
});

test('shows neutral detection rather than a login prompt until local status is known', () => {
  for (const patConfigured of [false, true]) {
    const { body, local } = renderWebview({ patConfigured, account: { loggedIn: undefined } });
    assert.match(body, /账号与认证<\/h2>.*data-action="refreshAccount">刷新<\/button>.*auth-list/);
    assert.match(local, /class="auth-dot"/);
    assert.match(local, /class="auth-badge">检测中…/);
    assert.match(local, /class="auth-row-sub">正在检查本机 qodercli 登录态…/);
    assert.doesNotMatch(body, /未登录|qodercli login|auth-badge warn/);
  }
});

test('uses shrinkable rows and wraps PAT actions below the text in narrow panes', () => {
  const html = new QoderControlCenter().html();
  assert.ok(html.includes('repeat(auto-fit, minmax(min(100%, 360px), 1fr))'));
  assert.match(html, /@media \(max-width: 840px\) \{ \.models \{ grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(html, /\.auth-row \+ \.auth-row \{ border-top: 1px solid var\(--line\)/);
  assert.match(html, /@media \(max-width: 560px\) \{\s*\.auth-row \{ flex-wrap: wrap;[^}]*\}\s*\.auth-row-actions \{[^}]*margin-left: 18px/);
  for (const selector of ['.shell', '.section', '.auth-row', '.auth-row-main', '.model', '.model-heading']) {
    assert.ok(html.split(`${selector} {`)[1].split('}')[0].includes('min-width: 0'), selector);
  }
  for (const selector of ['header', '.section-head', '.auth-row-head', '.status', '.auth-row-actions']) {
    assert.ok(html.split(`${selector} {`)[1].split('}')[0].includes('flex-wrap: wrap'), selector);
  }
});

test('offers terminal login without highlighting either row when signed out', () => {
  const { body, local } = renderWebview({ patConfigured: false, account: { loggedIn: false } });
  assert.doesNotMatch(body, /auth-row active|dot good|data-action="clearPat"/);
  assert.match(local, /class="auth-dot warn"/);
  assert.match(local, /class="auth-badge warn">未登录/);
  assert.match(local, /运行 <code>qodercli login<\/code> 即可使用/);
});

test('escapes CLI errors in a status line instead of suggesting login', () => {
  for (const loggedIn of [undefined, false]) {
    const { body, local } = renderWebview({ account: { loggedIn, probeError: '<probe>', statusError: '<status>' } });
    assert.match(body, /状态读取失败/);
    assert.match(local, /class="auth-dot warn"/);
    assert.match(local, /class="auth-badge warn">探测失败/);
    assert.match(local, /class="auth-row-error" role="status">&lt;probe&gt; · &lt;status&gt;<\/div>/);
    assert.doesNotMatch(body, /<probe>|<status>|qodercli login/);
  }
});

test('places the only settings action in the collapsed summary after the model catalog', () => {
  const { body } = renderWebview({ config: { nativeToolLoop: false } });
  const header = body.match(/<header>[\s\S]*?<\/header>/)[0];
  assert.match(header, /本地 qodercli 桥接 · 原生 Copilot Chat 体验/);
  assert.match(header, /data-action="openRepository"/);
  assert.doesNotMatch(header, /高级设置|openSettings/);
  assert.equal(body.match(/data-action="openSettings"/g)?.length, 1);
  const headings = [...body.matchAll(/(?:<h2>|<span class="settings-summary-title">)([^<]+)/g)];
  assert.deepEqual(headings.map((match) => match[1]), ['账号与认证', '用量', '模型目录', '高级设置（排障 / 超时）']);
  assert.match(body, /<\/section><div class="notice warn">工具调用已关闭[^<]*<\/div><section [^>]*><div [^>]*><h2>用量/);
  assert.match(body, /<details [^>]*id="globalSettings"><summary [^>]*>.*?data-action="openSettings">在设置中打开<\/button><\/summary>/s);
});

test('opens immediately, reveals the existing panel, masks email, and refreshes state', async () => {
  const harness = createHarness();
  try {
    harness.center.open();
    assert.equal(harness.panels.length, 1);
    const panel = harness.panel();
    assert.equal(panel.title, 'Qoder Control Center');
    assert.equal(panel.panelOptions.enableScripts, true);
    assert.equal(panel.panelOptions.retainContextWhenHidden, true);
    assert.ok(panel.webview.html.includes('Qoder 设置'));
    assert.equal(panel.hasMessageListener, true);
    await waitFor(() => harness.latestState()?.account?.cliPath === '/usr/local/bin/qodercli');
    assert.ok(harness.stateMessages().length >= 1);

    const state = harness.latestState();
    assert.equal(state.patConfigured, false);
    assert.equal(state.loadedFromQoder, true);
    assert.equal(state.account.cliPath, '/usr/local/bin/qodercli');
    assert.equal(state.account.cliVersion, '1.1.109');
    assert.equal(state.account.loggedIn, true);
    assert.equal(state.account.authSource, 'local');
    assert.equal(state.account.emailMasked, 'al***@example.com');
    assert.deepEqual(state.models.map((model) => model.id), ['gmodel']);
    assert.equal(state.models[0].maxContextWindow, 1_000_000);
    assert.equal(state.models[0].availableContextWindows.length, 3);
    assert.equal(state.config.nativeToolLoop, true);
    assert.equal(state.config.maxNativeTools, 128);
    assert.deepEqual(state.sessionCredits, { turnCount: 2, totalCredits: 12.5, lastCredits: 0.5 });
    const serialized = JSON.stringify(harness.messages);
    assert.equal(serialized.includes('alice.smith@example.com'), false);
    assert.ok(serialized.includes('al***@example.com'));

    const beforeReveal = harness.stateMessages().length;
    harness.center.open();
    assert.equal(harness.panels.length, 1);
    assert.equal(panel.revealCalls.length, 1);
    await waitFor(() => harness.stateMessages().length > beforeReveal);

    await harness.center.showLoginStatus();
    assert.equal(harness.panels.length, 1);

    harness.center.dispose();
    assert.equal(panel.disposed, true);
    harness.center.open();
    assert.equal(harness.panels.length, 2);
    await waitFor(() => harness.panels[1].webview.html.includes('Qoder 设置'));
  } finally {
    harness.restore();
  }
});

test('never exposes PATs or raw emails from status failures', async () => {
  const harness = createHarness({
    token: 'pat-secret-value-123',
    provider: {
      async getProbeInfo() { throw new Error('probe failed for ops@example.com Bearer bearer-secret'); },
      async getCliStatus() { throw new Error('status failed for owner@example.com'); },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => Boolean(harness.latestState()?.account?.probeError
      && harness.latestState()?.account?.statusError));
    const state = harness.latestState();
    assert.equal(state.patConfigured, true);
    assert.equal(state.account.emailMasked, undefined);
    assert.match(state.account.probeError, /probe failed for op\*\*\*@example\.com/);
    assert.match(state.account.probeError, /Bearer \[redacted\]/);
    assert.match(state.account.statusError, /status failed for ow\*\*\*@example\.com/);
    const serialized = JSON.stringify(harness.messages);
    for (const secret of [
      'pat-secret-value-123',
      'ops@example.com',
      'owner@example.com',
      'bearer-secret',
    ]) {
      assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
    }
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('posts cached state immediately before slow CLI probes resolve', async () => {
  let resolveProbe;
  let resolveStatus;
  const harness = createHarness({
    provider: {
      getProbeInfo() {
        return new Promise((resolve) => { resolveProbe = resolve; });
      },
      getCliStatus() {
        return new Promise((resolve) => { resolveStatus = resolve; });
      },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1, 200);
    const first = harness.latestState();
    assert.ok(first);
    assert.deepEqual(first.account, {});
    assert.equal(first.patConfigured, false);
    assert.equal(first.loadedFromQoder, true);
    assert.deepEqual(first.models.map((model) => model.id), ['gmodel']);
    assert.equal(first.usageStatus, 'not-loaded');
    assert.equal(harness.provider.calls.catalog >= 1, true);

    resolveProbe({ cliPath: '/usr/local/bin/qodercli', version: '1.1.109', helpAvailable: true });
    resolveStatus({ ...accountFixture });
    await waitFor(() => harness.latestState()?.account?.loggedIn === true);
    const updated = harness.latestState();
    assert.equal(updated.account.cliPath, '/usr/local/bin/qodercli');
    assert.equal(updated.account.cliVersion, '1.1.109');
    assert.equal(updated.account.emailMasked, 'al***@example.com');
    assert.deepEqual(updated.models.map((model) => model.id), ['gmodel']);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('a slow catalog cannot replace a newer local login with an empty snapshot', async () => {
  let finishCatalog;
  let finishStatus;
  const harness = createHarness({
    token: 'stored-pat',
    provider: {
      async getCatalogSnapshot({ allowNetwork }) {
        if (allowNetwork) await new Promise((resolve) => { finishCatalog = resolve; });
        return { models: [liveModel], loadedFromQoder: true, refreshedAt: 100 };
      },
      getCliStatus() { return new Promise((resolve) => { finishStatus = resolve; }); },
    },
  });
  try {
    harness.center.open();
    harness.panel().send({ type: 'ready' });
    await waitFor(() => finishCatalog && finishStatus && harness.latestState()?.usageStatus === 'loaded');
    assert.deepEqual(harness.latestState().account, {});
    const reads = harness.provider.calls.catalog;
    finishStatus(accountFixture);
    await waitFor(() => harness.latestState().account.loggedIn === true);
    assert.equal(harness.provider.calls.catalog, reads);
    finishCatalog();
    await waitFor(() => harness.latestState().catalogStatus === 'loaded');
    assert.equal(harness.latestState().account.cliVersion, '1.1.109');
    assert.equal(harness.latestState().account.emailMasked, 'al***@example.com');
    assert.equal(harness.latestState().usageStatus, 'loaded');
  } finally {
    harness.center.dispose();
    harness.restore();
  }
});

test('explicit refresh supersedes an in-flight check and always checks local status even with a PAT', async () => {
  const probes = [];
  const statuses = [];
  let finishOldStatus;
  const harness = createHarness({
    token: 'stored-pat',
    provider: {
      getProbeInfo(force) {
        probes.push(force);
        return { version: force ? '1.2.6' : '1.1.109' };
      },
      getCliStatus(force, options) {
        statuses.push({ force, ...options });
        if (!force) return new Promise((resolve) => { finishOldStatus = resolve; });
        return accountFixture;
      },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => finishOldStatus);
    harness.panel().send({ type: 'refreshAccount' });
    await waitFor(() => harness.latestState().account.loggedIn === true);
    assert.equal(harness.latestState().patConfigured, true);
    assert.equal(harness.latestState().account.authSource, 'local');
    assert.equal(harness.latestState().account.emailMasked, 'al***@example.com');
    finishOldStatus({ loggedIn: false });
    await flush();
    assert.equal(harness.latestState().account.cliVersion, '1.2.6');
    assert.equal(harness.latestState().account.loggedIn, true);
    harness.panel().send({ type: 'refreshModels' });
    await waitFor(() => harness.latestState().catalogStatus === 'loaded' && harness.latestState().account.loggedIn);
    harness.panel().send({ type: 'refreshUsage' });
    await waitFor(() => harness.latestState().usageStatus === 'loaded' && harness.latestState().account.loggedIn);
    assert.deepEqual(probes, [false, true, true, true]);
    assert.deepEqual(statuses, probes.map((force) => ({ force, ignorePat: true })));
  } finally {
    harness.center.dispose();
    harness.restore();
  }
});

test('a missing login result is an error and an account refresh can recover', async () => {
  const harness = createHarness({ provider: { getCliStatus: (force) => force ? accountFixture : {} } });
  try {
    harness.center.open();
    await waitFor(() => harness.latestState()?.account.statusError);
    assert.equal(harness.latestState().account.loggedIn, undefined);
    harness.panel().send({ type: 'refreshAccount' });
    await waitFor(() => harness.latestState().account.loggedIn === true);
    assert.equal(harness.latestState().account.statusError, undefined);
  } finally {
    harness.center.dispose();
    harness.restore();
  }
});

test('reports a sanitized error with retry action when initial state fails', async () => {
  const harness = createHarness({
    provider: {
      async getCatalogSnapshot() {
        throw new Error('catalog exploded for user@example.com');
      },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => harness.messages.some((message) => message?.type === 'error'));
    const error = harness.messages.filter((message) => message?.type === 'error').at(-1);
    assert.match(error.message, /catalog exploded for us\*\*\*@example\.com/);
    assert.equal(error.message.includes('user@example.com'), false);
    const html = harness.panel().webview.html;
    assert.ok(html.includes('data-action="retryState"'));
    assert.ok(html.includes('读取 Qoder 状态失败，请重试'));
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('loads live quota after ready and refreshes it on demand', async () => {
  const harness = createHarness();
  try {
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1);
    harness.panel().send({ type: 'ready' });
    await waitFor(() => harness.latestState()?.usageStatus === 'loaded');
    const state = harness.latestState();
    assert.equal(state.usage.source, 'organization');
    assert.equal(state.usage.primary.remaining, 8498);
    assert.equal(typeof state.usageUpdatedAt, 'number');
    assert.equal(state.usageMessage, undefined);
    assert.equal(harness.provider.calls.fetchUsage, 1);
    assert.deepEqual(harness.provider.calls.lastFetchUsageOptions, { force: false });

    harness.panel().send({ type: 'refreshUsage' });
    await waitFor(() => harness.provider.calls.fetchUsage === 2);
    await waitFor(() => harness.latestState()?.usageStatus === 'loaded');
    assert.deepEqual(harness.provider.calls.lastFetchUsageOptions, { force: true });
    assert.equal(harness.latestState().usage.primary.remaining, 8498);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('shows an honest session credits summary when quota details are unavailable', async () => {
  const harness = createHarness({
    provider: {
      async fetchUsageSnapshot() { return undefined; },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1);
    harness.panel().send({ type: 'ready' });
    await waitFor(() => harness.latestState()?.usageStatus === 'unavailable');
    const state = harness.latestState();
    assert.equal(state.usage, undefined);
    assert.match(state.usageMessage, /本地会话 credits 摘要/);
    assert.deepEqual(state.sessionCredits, { turnCount: 2, totalCredits: 12.5, lastCredits: 0.5 });
    assert.equal(harness.provider.calls.fetchUsage, 1);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('sanitizes usage errors and ignores stale usage responses', async () => {
  const pending = [];
  let mode = 'defer';
  const harness = createHarness({
    provider: {
      fetchUsageSnapshot(options) {
        if (mode === 'throw') throw new Error('usage failed for user@example.com');
        return new Promise((resolve, reject) => {
          pending.push({ resolve, reject, options });
        });
      },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1);
    harness.panel().send({ type: 'refreshUsage' });
    await waitFor(() => pending.length === 1);
    harness.panel().send({ type: 'refreshUsage' });
    await waitFor(() => pending.length === 2);

    pending[1].resolve({
      plan: 'enterprise',
      source: 'organization',
      primary: { used: 10, total: 100, remaining: 90, percentage: 10, unit: 'credits' },
    });
    await waitFor(() => harness.latestState()?.usage?.primary?.remaining === 90);
    pending[0].resolve({
      plan: 'enterprise',
      source: 'organization',
      primary: { used: 50, total: 100, remaining: 50, percentage: 50, unit: 'credits' },
    });
    await flush(30);
    assert.equal(harness.latestState().usage.primary.remaining, 90);

    mode = 'throw';
    harness.panel().send({ type: 'refreshUsage' });
    await waitFor(() => harness.latestState()?.usageStatus === 'error');
    const state = harness.latestState();
    assert.match(state.usageMessage, /usage failed for us\*\*\*@example\.com/);
    assert.equal(state.usageMessage.includes('user@example.com'), false);
    assert.equal(state.usage.primary.remaining, 90);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('catalog refresh failures preserve usage, sanitize errors, and keep the panel open', async () => {
  let catalogMode = 'live';
  const harness = createHarness({
    provider: {
      async refreshModels() { return catalogMode !== 'fallback'; },
      async getCatalogSnapshot() {
        if (catalogMode === 'throw') throw new Error('catalog exploded for user@example.com');
        if (catalogMode === 'fallback') {
          return { models: [liveModel], loadedFromQoder: false, refreshedAt: 200 };
        }
        return { models: [liveModel], loadedFromQoder: true, refreshedAt: 100 };
      },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1);
    harness.panel().send({ type: 'ready' });
    await waitFor(() => harness.latestState()?.usageStatus === 'loaded');
    const usageRequests = harness.provider.calls.fetchUsage;

    catalogMode = 'fallback';
    harness.panel().send({ type: 'refreshModels' });
    await waitFor(() => harness.latestState()?.catalogStatus === 'error');
    const fallbackState = harness.latestState();
    assert.match(fallbackState.catalogMessage, /目录读取失败/);
    assert.equal(fallbackState.usageStatus, 'loaded');
    assert.equal(fallbackState.usage.primary.remaining, 8498);
    assert.equal(harness.provider.calls.fetchUsage, usageRequests);

    catalogMode = 'throw';
    harness.panel().send({ type: 'refreshModels' });
    await waitFor(() => harness.messages.some((message) => message?.type === 'error'));
    const errors = harness.messages.filter((message) => message?.type === 'error');
    assert.match(errors.at(-1).message, /catalog exploded for us\*\*\*@example\.com/);
    assert.equal(errors.at(-1).message.includes('user@example.com'), false);
    assert.equal(harness.panels.length, 1);
    assert.equal(harness.panel().disposed, false);
    assert.equal(harness.latestState().usage.primary.remaining, 8498);

    catalogMode = 'live';
    harness.center.settingsChanged();
    await waitFor(() => harness.stateMessages().at(-1)?.loadedFromQoder === true);
    assert.equal(harness.latestState().usage.primary.remaining, 8498);

    harness.panel().send(null);
    harness.panel().send('malformed');
    harness.panel().send([]);
    harness.panel().send({ type: 'setSetting', key: 'cliPath', value: '/tmp/evil' });
    await flush(20);
    assert.equal(harness.writes.length, 0);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('validates and serializes global settings writes and reports errors in place', async () => {
  const harness = createHarness();
  try {
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1);
    const panel = harness.panel();
    panel.send(null);
    panel.send('bad');
    panel.send([]);
    panel.send({ type: 'setSetting', key: 'unknownKey', value: true });
    panel.send({ type: 'setSetting', key: 'nativeToolLoop', value: 'yes' });
    await flush(20);
    assert.equal(harness.writes.length, 0, JSON.stringify(harness.writes));
    assert.equal(harness.provider.calls.notify, 0);

    const validSettings = [
      ['debugLogging', true, true],
      ['maxNativeTools', 999, 128],
      ['sdkIdleTimeoutMs', 1, 30_000],
      ['nativeToolResultTimeoutMs', 9_999_999, 1_800_000],
      ['maxInlineReferenceChars', -10, 0],
      ['includePartialMessages', false, false],
    ];
    for (const [key, value] of validSettings) {
      panel.send({ type: 'setSetting', key, value });
    }
    await waitFor(() => harness.writes.length === validSettings.length);
    await waitFor(() => harness.provider.calls.notify === validSettings.length);
    for (let index = 0; index < validSettings.length; index += 1) {
      const [key, value, expected] = validSettings[index];
      assert.deepEqual(harness.writes[index], {
        key,
        value: expected,
        scope: vscode.ConfigurationTarget.Global,
      });
    }
    await waitFor(() => harness.messages.filter((message) => message?.type === 'saved').length >= validSettings.length);
    assert.equal(harness.messages.some((message) => message?.type === 'error'), false);

    let releaseFirst;
    let blockedOnce = false;
    const updateOrder = [];
    let failEmailError = false;
    harness.setUpdateHook(async (key) => {
      updateOrder.push(key);
      if (key === 'nativeToolLoop' && !blockedOnce) {
        blockedOnce = true;
        await new Promise((resolve) => { releaseFirst = resolve; });
      }
      if (failEmailError && key === 'debugLogging') {
        throw new Error('disk full for user@example.com');
      }
    });
    const writesBefore = harness.writes.length;
    panel.send({ type: 'setSetting', key: 'nativeToolLoop', value: false });
    panel.send({ type: 'setSetting', key: 'includePartialMessages', value: true });
    await waitFor(() => updateOrder.length === 1);
    await flush(20);
    assert.deepEqual(updateOrder, ['nativeToolLoop']);
    assert.equal(harness.writes.length, writesBefore);
    releaseFirst();
    await waitFor(() => harness.writes.length === writesBefore + 2);
    assert.deepEqual(updateOrder, ['nativeToolLoop', 'includePartialMessages']);
    assert.equal(harness.writes.at(-2).value, false);
    assert.equal(harness.writes.at(-1).value, true);

    failEmailError = true;
    const errorCount = harness.messages.filter((message) => message?.type === 'error').length;
    panel.send({ type: 'setSetting', key: 'debugLogging', value: true });
    await waitFor(() => harness.messages.filter((message) => message?.type === 'error').length === errorCount + 1);
    const errorMessage = harness.messages.filter((message) => message?.type === 'error').at(-1);
    assert.match(errorMessage.message, /^保存失败：disk full for us\*\*\*@example\.com/);
    assert.equal(errorMessage.message.includes('user@example.com'), false);
    assert.equal(harness.panels.length, 1);
    assert.ok(harness.panel().webview.html.includes('Qoder 设置'));

    failEmailError = false;
    const writesBeforeRecovery = harness.writes.length;
    panel.send({ type: 'setSetting', key: 'nativeToolLoop', value: true });
    await waitFor(() => harness.writes.length === writesBeforeRecovery + 1);
    assert.equal(harness.writes.at(-1).value, true);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('writes validated model overrides and resets them immediately', async () => {
  const harness = createHarness({
    config: {
      modelOverrides: { gmodel: { contextWindow: 200_000, reasoningEffort: 'low' } },
    },
  });
  try {
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1);
    assert.deepEqual(harness.latestState().models[0].override, {
      contextWindow: 200_000,
      reasoningEffort: 'low',
    });
    const panel = harness.panel();

    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: 300_000 });
    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'unknown', value: 1 });
    panel.send({ type: 'setModelSetting', modelId: 'missing', key: 'contextWindow', value: 400_000 });
    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'reasoningEffort', value: 'bogus' });
    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: -5 });
    await flush(30);
    assert.equal(harness.writes.length, 0, JSON.stringify(harness.writes));
    assert.equal(harness.provider.calls.notify, 0);

    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: 400_000 });
    await waitFor(() => harness.writes.length === 1);
    await waitFor(() => harness.provider.calls.notify === 1);
    assert.deepEqual(harness.writes[0], {
      key: 'modelOverrides',
      value: { gmodel: { contextWindow: 400_000, reasoningEffort: 'low' } },
      scope: vscode.ConfigurationTarget.Global,
    });
    await waitFor(() => harness.latestState()?.models?.[0]?.override?.contextWindow === 400_000);

    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'reasoningEffort', value: 'max' });
    await waitFor(() => harness.writes.length === 2);
    assert.deepEqual(harness.writes[1].value, {
      gmodel: { contextWindow: 400_000, reasoningEffort: 'max' },
    });

    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'reasoningEffort', value: 'auto' });
    await waitFor(() => harness.writes.length === 3);
    assert.deepEqual(harness.writes[2].value, { gmodel: { contextWindow: 400_000 } });

    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: '__model_default__' });
    await waitFor(() => harness.writes.length === 4);
    assert.deepEqual(harness.writes[3].value, {});
    await waitFor(() => harness.latestState()?.models?.[0]?.override === undefined);

    panel.send({ type: 'resetModel', modelId: 'gmodel' });
    await flush(20);
    assert.equal(harness.writes.length, 4);

    panel.send({ type: 'setModelSetting', modelId: 'gmodel', key: 'contextWindow', value: 200_000 });
    await waitFor(() => harness.writes.length === 5);
    assert.deepEqual(harness.writes[4].value, { gmodel: { contextWindow: 200_000 } });
    const notifyBeforeReset = harness.provider.calls.notify;
    panel.send({ type: 'resetModel', modelId: 'gmodel' });
    await waitFor(() => harness.writes.length === 6);
    assert.deepEqual(harness.writes[5].value, {});
    await waitFor(() => harness.provider.calls.notify === notifyBeforeReset + 1);
    await waitFor(() => harness.latestState()?.models?.[0]?.override === undefined);

    panel.send({ type: 'resetModel' });
    panel.send({ type: 'setModelSetting', modelId: 'gmodel' });
    await flush(20);
    assert.equal(harness.writes.length, 6);
    harness.center.dispose();
  } finally {
    harness.restore();
  }
});

test('delegates openSettings, PAT, and log actions safely', async () => {
  let logs = 0;
  const harness = createHarness({
    centerOptions: { showLog: () => { logs += 1; } },
  });
  try {
    harness.center.showLog();
    assert.equal(logs, 1);
    harness.center.open();
    await waitFor(() => harness.stateMessages().length >= 1);
    const panel = harness.panel();
    panel.send({ type: 'openSettings' });
    await waitFor(() => harness.executed.length === 1);
    assert.deepEqual(harness.executed[0], [
      'workbench.action.openSettings',
      'qoderBridge',
    ]);
    panel.send({ type: 'setPat' });
    await waitFor(() => harness.executed.length === 2);
    assert.deepEqual(harness.executed[1], ['qoderBridge.setPat']);
    panel.send({ type: 'clearPat' });
    await waitFor(() => harness.executed.length === 3);
    assert.deepEqual(harness.executed[2], ['qoderBridge.clearPat']);
    await flush(30);
    assert.equal(harness.messages.some((message) => message?.type === 'error'), false);
  } finally {
    harness.restore();
  }
});
