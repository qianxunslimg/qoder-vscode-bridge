import assert from 'node:assert/strict';
import test from 'node:test';

import '../scripts/vscode-mock-require.cjs';
import vscode from '../scripts/vscode-mock-runtime.cjs';

const {
  DEFAULT_MAX_INLINE_REFERENCE_CHARS,
  DEFAULT_MAX_NATIVE_TOOLS,
  DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
  DEFAULT_SDK_IDLE_TIMEOUT_MS,
  REASONING_EFFORTS,
  readConfig,
  readModelOverrides,
} = await import('../out/config.js');

function withConfiguration(handler, fn) {
  const original = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({ get: handler, async update() {} });
  try {
    return fn();
  } finally {
    vscode.workspace.getConfiguration = original;
  }
}

test('defaults match the qodercli bridge configuration', () => {
  const config = readConfig();
  assert.equal(config.cliPath, '');
  assert.deepEqual(config.modelOverrides, {});
  assert.equal(config.includePartialMessages, true);
  assert.equal(config.nativeToolLoop, true);
  assert.equal(config.nativeToolResultTimeoutMs, DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS);
  assert.equal(config.nativeToolResultTimeoutMs, 300_000);
  assert.equal(config.sdkIdleTimeoutMs, DEFAULT_SDK_IDLE_TIMEOUT_MS);
  assert.equal(config.debugLogging, true);
  assert.equal(config.maxNativeTools, DEFAULT_MAX_NATIVE_TOOLS);
  assert.equal(config.maxNativeTools, 128);
  assert.equal(config.maxInlineReferenceChars, DEFAULT_MAX_INLINE_REFERENCE_CHARS);
  assert.equal(config.maxInlineReferenceChars, 24_000);
  assert.deepEqual(REASONING_EFFORTS, ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'off']);
});

test('reads custom values and trims the CLI path', () => {
  withConfiguration((key, fallback) => ({
    cliPath: '  /opt/qodercli  ',
    includePartialMessages: false,
    nativeToolLoop: false,
    debugLogging: false,
    modelOverrides: { Fast: { reasoningEffort: 'high', contextWindow: 400_000 } },
  }[key] ?? fallback), () => {
    const config = readConfig();
    assert.equal(config.cliPath, '/opt/qodercli');
    assert.equal(config.includePartialMessages, false);
    assert.equal(config.nativeToolLoop, false);
    assert.equal(config.debugLogging, false);
    assert.deepEqual(config.modelOverrides, {
      Fast: { reasoningEffort: 'high', contextWindow: 400_000 },
    });
  });
});

test('clamps and falls back for non-finite or out-of-range numeric settings', () => {
  withConfiguration((key, fallback) => {
    switch (key) {
      case 'maxNativeTools':
        return 999.9;
      case 'nativeToolResultTimeoutMs':
        return -1;
      case 'sdkIdleTimeoutMs':
        return 'not-a-number';
      case 'maxInlineReferenceChars':
        return -5;
      default:
        return fallback;
    }
  }, () => {
    const config = readConfig();
    assert.equal(config.maxNativeTools, 128);
    assert.equal(config.nativeToolResultTimeoutMs, 5_000);
    assert.equal(config.sdkIdleTimeoutMs, DEFAULT_SDK_IDLE_TIMEOUT_MS);
    assert.equal(config.maxInlineReferenceChars, 0);
  });

  withConfiguration((key, fallback) => {
    if (key === 'sdkIdleTimeoutMs') return 1;
    if (key === 'nativeToolResultTimeoutMs') return 1_800_000;
    if (key === 'maxNativeTools') return 1;
    return fallback;
  }, () => {
    const config = readConfig();
    assert.equal(config.sdkIdleTimeoutMs, 30_000);
    assert.equal(config.nativeToolResultTimeoutMs, 1_800_000);
    assert.equal(config.maxNativeTools, 8);
  });

  withConfiguration((key, fallback) => {
    if (key === 'sdkIdleTimeoutMs') return Number.POSITIVE_INFINITY;
    if (key === 'includePartialMessages') return 'yes';
    if (key === 'cliPath') return 123;
    return fallback;
  }, () => {
    const config = readConfig();
    assert.equal(config.sdkIdleTimeoutMs, DEFAULT_SDK_IDLE_TIMEOUT_MS);
    assert.equal(config.includePartialMessages, true);
    assert.equal(config.cliPath, '');
  });
});

test('validates per-model overrides and drops malformed fields', () => {
  const overrides = readModelOverrides({
    ' Fast ': { reasoningEffort: 'high', contextWindow: 400_000, contextWindowPolicy: 'default' },
    invalidEffort: { reasoningEffort: 'extreme' },
    invalidWindowLow: { contextWindow: 512 },
    invalidWindowHigh: { contextWindow: 10_000_001 },
    invalidWindowType: { contextWindow: '400000' },
    invalidPolicy: { contextWindowPolicy: 'minimal' },
    fractional: { contextWindow: 200_000.9 },
    empty: {},
    '   ': { reasoningEffort: 'low' },
    array: [],
    null: null,
    string: 'nope',
  });

  assert.deepEqual(overrides, {
    Fast: { reasoningEffort: 'high', contextWindow: 400_000, contextWindowPolicy: 'default' },
    fractional: { contextWindow: 200_000 },
  });
  assert.deepEqual(readModelOverrides(null), {});
  assert.deepEqual(readModelOverrides([]), {});
  assert.deepEqual(readModelOverrides('invalid'), {});
});
