import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import '../scripts/vscode-mock-require.cjs';

const require = createRequire(import.meta.url);
const vscode = require('vscode');
const { QoderControlCenter, updateModelOverride } = await import('../out/controlCenter.js');

function restoreWindow(previousWindow, previousCommands) {
  vscode.window = previousWindow;
  vscode.commands = previousCommands;
}

test('updateModelOverride merges, validates, and deletes per-model settings', () => {
  let overrides = {};
  overrides = updateModelOverride(overrides, 'Fast', { reasoningEffort: 'high' });
  assert.deepEqual(overrides, { Fast: { reasoningEffort: 'high' } });
  overrides = updateModelOverride(overrides, 'Fast', { contextWindow: 400_000 });
  assert.deepEqual(overrides, { Fast: { reasoningEffort: 'high', contextWindow: 400_000 } });
  overrides = updateModelOverride(overrides, 'Ultimate', { contextWindow: 1_000_000 });
  assert.deepEqual(overrides, {
    Fast: { reasoningEffort: 'high', contextWindow: 400_000 },
    Ultimate: { contextWindow: 1_000_000 },
  });
  overrides = updateModelOverride(overrides, 'Fast', { contextWindow: undefined });
  assert.deepEqual(overrides, {
    Fast: { reasoningEffort: 'high' },
    Ultimate: { contextWindow: 1_000_000 },
  });
  overrides = updateModelOverride(overrides, 'Ultimate', null);
  assert.deepEqual(overrides, { Fast: { reasoningEffort: 'high' } });
  overrides = updateModelOverride(overrides, 'Fast', { reasoningEffort: 'invalid', contextWindow: 1 });
  assert.deepEqual(overrides, {});
  assert.deepEqual(updateModelOverride(overrides, '   ', { reasoningEffort: 'low' }), {});
});

test('login status summarizes PAT, qodercli probe, login state, and credits', async () => {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const messages = [];
  vscode.window = {
    async showInformationMessage(message) { messages.push(message); },
  };
  vscode.commands = {};
  const center = new QoderControlCenter({}, {
    async refreshModels() { return true; },
    async getProbeInfo() { return { cliPath: '/usr/local/bin/qodercli', version: '1.1.109', helpAvailable: true }; },
    async getCliStatus() {
      return {
        loggedIn: true,
        version: '1.1.109',
        authSource: 'local',
        accountType: 'enterprise',
        loginMethod: 'browser',
        userType: 'enterprise',
        email: 'user@example.com',
      };
    },
    getCreditsSnapshot() { return { turnCount: 2, totalCredits: 3.5 }; },
  }, { async get() { return 'pat-secret'; } });
  try {
    await center.showLoginStatus();
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Personal Access Token：已配置/);
    assert.match(messages[0], /qodercli：1\.1\.109（\/usr\/local\/bin\/qodercli）/);
    assert.match(messages[0], /本地登录：已登录/);
    assert.match(messages[0], /认证来源：local/);
    assert.match(messages[0], /邮箱：user@example\.com/);
    assert.match(messages[0], /累计 credits：3\.5（2 次响应）/);
    assert.match(messages[0], /qodercli login/);
    assert.doesNotMatch(messages[0], /pat-secret/);
  } finally {
    restoreWindow(previousWindow, previousCommands);
  }
});

test('login status reports not-logged-in local CLI and status failures clearly', async () => {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const messages = [];
  vscode.window = {
    async showInformationMessage(message) { messages.push(message); },
  };
  vscode.commands = {};
  const center = new QoderControlCenter({}, {
    async refreshModels() { return false; },
    async getProbeInfo() { throw new Error('probe unavailable'); },
    async getCliStatus() { throw new Error('status failed'); },
    getCreditsSnapshot() { return { turnCount: 0, totalCredits: 0 }; },
  }, { async get() { return undefined; } });
  try {
    await center.showLoginStatus();
    assert.match(messages[0], /未配置（使用 qodercli 本地登录）/);
    assert.match(messages[0], /qodercli 探测失败：probe unavailable/);
    assert.match(messages[0], /qodercli status 调用失败：status failed/);
    assert.match(messages[0], /未登录时在终端运行 qodercli login/);
  } finally {
    restoreWindow(previousWindow, previousCommands);
  }
});

test('PAT configuration validates input, saves, refreshes, and clears', async () => {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const saved = [];
  const cleared = [];
  const messages = [];
  let input = '  token-value  ';
  let refreshes = 0;
  vscode.window = {
    async showInputBox() { return input; },
    async showInformationMessage(message) { messages.push(['info', message]); },
    async showWarningMessage(message) { messages.push(['warning', message]); },
  };
  vscode.commands = {};
  const store = {
    async get() { return undefined; },
    async set(value) { saved.push(value); },
    async clear() { cleared.push(true); },
  };
  const center = new QoderControlCenter({}, {
    async refreshModels() { refreshes += 1; return true; },
  }, store);
  try {
    assert.equal(await center.setPat(), true);
    assert.deepEqual(saved, ['token-value']);
    assert.deepEqual(messages.at(-1), ['info', 'Qoder PAT 已安全保存；模型目录已就绪。']);

    input = '   ';
    assert.equal(await center.setPat(), false);
    assert.equal(saved.length, 1);

    input = 'another';
    refreshes = 0;
    const failingCenter = new QoderControlCenter({}, {
      async refreshModels() { return false; },
    }, store);
    assert.equal(await failingCenter.setPat(), true);
    assert.deepEqual(messages.at(-1), ['warning', 'Qoder PAT 已安全保存，但暂时无法读取模型目录；稍后可重试刷新。']);

    await clearPatAndCheck(center, cleared, messages);
  } finally {
    restoreWindow(previousWindow, previousCommands);
  }
});

async function clearPatAndCheck(center, cleared, messages) {
  await center.clearPat();
  assert.deepEqual(cleared, [true]);
  assert.deepEqual(messages.at(-1), ['info', 'Qoder PAT 已清除；后续将使用 qodercli 本地登录。']);
}

test('refreshModels reports loaded and fallback states through notifications', async () => {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const messages = [];
  let loaded = true;
  vscode.window = {
    async showInformationMessage(message) { messages.push(['info', message]); },
    async showWarningMessage(message) { messages.push(['warning', message]); },
  };
  vscode.commands = {};
  const center = new QoderControlCenter({}, {
    async refreshModels() { return loaded; },
  }, { async get() { return undefined; } });
  try {
    assert.equal(await center.refreshModels(), true);
    assert.deepEqual(messages.at(-1), ['info', 'Qoder 模型目录已从 qodercli 刷新。']);
    loaded = false;
    assert.equal(await center.refreshModels(), false);
    assert.deepEqual(messages.at(-1), [
      'warning',
      '无法从 qodercli 读取模型目录，已保留内置回退模型列表。',
    ]);
  } finally {
    restoreWindow(previousWindow, previousCommands);
  }
});

test('open loops through QuickPick actions and reports action errors without crashing', async () => {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const calls = [];
  const errors = [];
  let step = 0;
  vscode.window = {
    async showQuickPick(items) {
      calls.push(items.map((item) => item.action));
      step += 1;
      if (step === 1) return items.find((item) => item.action === 'refreshModels');
      if (step === 2) return items.find((item) => item.action === 'setPat');
      return undefined;
    },
    async showInputBox() { throw new Error('input exploded'); },
    async showErrorMessage(message) { errors.push(message); },
    async showInformationMessage() {},
    async showWarningMessage() {},
  };
  vscode.commands = {};
  let refreshes = 0;
  const center = new QoderControlCenter({}, {
    async refreshModels() { refreshes += 1; return true; },
  }, { async get() { return undefined; } });
  try {
    await center.open();
    assert.equal(refreshes, 1);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], [
      'loginStatus',
      'refreshModels',
      'setPat',
      'clearPat',
      'modelOverrides',
      'openSettings',
      'showLog',
    ]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /操作失败：input exploded/);
    center.accountChanged();
    center.dispose();
  } finally {
    restoreWindow(previousWindow, previousCommands);
  }
});

test('configureModelOverride writes validated overrides to global settings', async () => {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const writes = [];
  let values = {};
  const messages = [];
  let modelPickStep = 0;
  let field = 'reasoningEffort';
  let inputValue = '';
  vscode.workspace.getConfiguration = () => ({
    get(key, fallback) {
      if (key === 'modelOverrides') return values;
      return fallback;
    },
    async update(key, value, scope) {
      values = value;
      writes.push({ key, value, scope });
    },
  });
  vscode.window = {
    async showQuickPick(items) {
      modelPickStep += 1;
      if (modelPickStep === 1) return items[0];
      if (modelPickStep === 2) {
        return field === null ? items.find((item) => item.key === null) : items.find((item) => item.key === field);
      }
      if (modelPickStep === 3) return items.find((item) => item.value === 'high');
      return undefined;
    },
    async showInputBox() { return inputValue; },
    async showInformationMessage(message) { messages.push(message); },
    async showWarningMessage() {},
    async showErrorMessage() {},
  };
  vscode.commands = {};
  const center = new QoderControlCenter({}, {
    async refreshModels() { return true; },
    async getCatalogSnapshot() { return { models: [{ id: 'Fast', name: 'Fast' }] }; },
  }, { async get() { return undefined; } });
  try {
    await center.configureModelOverride();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], {
      key: 'modelOverrides',
      value: { Fast: { reasoningEffort: 'high' } },
      scope: vscode.ConfigurationTarget.Global,
    });
    assert.match(messages.at(-1), /已为 Fast 设置推理强度：high/);

    modelPickStep = 0;
    field = 'contextWindow';
    inputValue = '300000';
    await center.configureModelOverride();
    assert.deepEqual(values.Fast, { reasoningEffort: 'high', contextWindow: 300_000 });

    modelPickStep = 0;
    inputValue = '';
    await center.configureModelOverride();
    assert.deepEqual(values.Fast, { reasoningEffort: 'high' });

    modelPickStep = 0;
    field = null;
    await center.configureModelOverride();
    assert.deepEqual(values, {});
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
    restoreWindow(previousWindow, previousCommands);
  }
});

test('openSettings and showLog delegate to VS Code commands or provided callback', async () => {
  const previousWindow = vscode.window;
  const previousCommands = vscode.commands;
  const executed = [];
  vscode.window = {};
  vscode.commands = {
    async executeCommand(...args) { executed.push(args); },
  };
  let logs = 0;
  const center = new QoderControlCenter({}, { async refreshModels() { return true; } }, {}, {
    showLog: () => { logs += 1; },
  });
  try {
    await center.openSettings();
    assert.deepEqual(executed[0], ['workbench.action.openSettings', 'qoderBridge']);
    await center.showLog();
    assert.equal(logs, 1);
    const fallbackCenter = new QoderControlCenter({}, { async refreshModels() { return true; } }, {});
    await fallbackCenter.showLog();
    assert.deepEqual(executed[1], ['workbench.action.output.toggleOutput']);
  } finally {
    restoreWindow(previousWindow, previousCommands);
  }
});
