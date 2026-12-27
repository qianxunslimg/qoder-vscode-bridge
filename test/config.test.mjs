import assert from 'node:assert/strict';
import test from 'node:test';

import '../scripts/vscode-mock-require.cjs';
import vscode from '../scripts/vscode-mock-runtime.cjs';

const {
  readConfig,
  DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
  DEFAULT_SDK_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_NATIVE_TOOLS,
} = await import('../out/config.js');

test('exposes the complete current VS Code host tool set by default', () => {
  assert.equal(DEFAULT_MAX_NATIVE_TOOLS, 91);
  assert.equal(readConfig().maxNativeTools, DEFAULT_MAX_NATIVE_TOOLS);
});

test('allows up to 100 turns by default without overriding a custom value', () => {
  assert.equal(readConfig().maxTurns, 100);
  const original = vscode.workspace.getConfiguration;
  try {
    vscode.workspace.getConfiguration = () => ({
      get(key, fallback) { return key === 'maxTurns' ? 25 : fallback; },
    });
    assert.equal(readConfig().maxTurns, 25);
  } finally {
    vscode.workspace.getConfiguration = original;
  }
});

test('keeps inline references bounded by default', () => {
  assert.equal(readConfig().maxInlineReferenceChars, 24000);
});

test('waits five minutes for a native tool result by default', () => {
  assert.equal(
    readConfig().nativeToolResultTimeoutMs,
    DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
  );
});

test('bounds SDK message inactivity independently of host tool duration', () => {
  assert.equal(readConfig().sdkIdleTimeoutMs, DEFAULT_SDK_IDLE_TIMEOUT_MS);

  const original = vscode.workspace.getConfiguration;
  try {
    vscode.workspace.getConfiguration = () => ({
      get(key, fallback) {
        if (key === 'sdkIdleTimeoutMs') return 1;
        if (key === 'nativeToolResultTimeoutMs') return 1_800_000;
        return fallback;
      },
    });
    assert.equal(readConfig().sdkIdleTimeoutMs, 30_000);
    assert.equal(readConfig().nativeToolResultTimeoutMs, 1_800_000);

    vscode.workspace.getConfiguration = () => ({
      get(key, fallback) {
        return key === 'sdkIdleTimeoutMs' ? Number.POSITIVE_INFINITY : fallback;
      },
    });
    assert.equal(readConfig().sdkIdleTimeoutMs, DEFAULT_SDK_IDLE_TIMEOUT_MS);
  } finally {
    vscode.workspace.getConfiguration = original;
  }
});

test('clamps and falls back for non-finite or out-of-range numeric settings', () => {
  const original = vscode.workspace.getConfiguration;
  try {
    vscode.workspace.getConfiguration = () => ({
      get(key, fallback) {
        switch (key) {
          case 'maxTurns':
            return Number.NaN;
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
      },
    });
    const config = readConfig();
    assert.equal(config.maxTurns, 100);
    assert.equal(config.maxNativeTools, 128);
    assert.equal(config.nativeToolResultTimeoutMs, 5_000);
    assert.equal(config.sdkIdleTimeoutMs, DEFAULT_SDK_IDLE_TIMEOUT_MS);
    assert.equal(config.maxInlineReferenceChars, 0);
  } finally {
    vscode.workspace.getConfiguration = original;
  }
});

test('enables bridge diagnostics by default', () => {
  assert.equal(readConfig().debugLogging, true);
});
