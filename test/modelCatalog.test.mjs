import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FALLBACK_MODEL_NAMES,
  buildModelQueryOptions,
  catalogToDescriptors,
  descriptorOrDefaults,
  descriptorsFromModelNames,
  fallbackModelDescriptors,
  fallbackModelNames,
  formatBillingLabel,
  formatTokenCount,
  isModelFree,
  modelDescriptorFromName,
} from '../out/modelCatalog.js';
import { descriptorToInformation } from '../out/modelInformation.js';

test('builds predictable descriptors from qodercli model names', () => {
  const auto = modelDescriptorFromName(' Auto ');
  assert.ok(auto);
  assert.equal(auto.id, 'Auto');
  assert.equal(auto.detail, '自动选择');
  assert.equal(auto.isDefault, true);
  assert.equal(auto.isReasoning, false);
  assert.deepEqual(auto.efforts, []);
  assert.equal(auto.defaultEffort, undefined);
  assert.equal(auto.supportsDisabled, false);
  assert.equal(auto.imageInput, true);
  assert.equal(auto.toolCalling, true);
  assert.equal(auto.maxContextWindow, 1_000_000);
  assert.equal(auto.defaultContextWindow, 200_000);
  assert.equal(auto.maxInputTokens, 114_688);
  assert.equal(auto.maxOutputTokens, 8_192);
  assert.deepEqual(auto.availableContextWindows, [200_000, 400_000, 1_000_000]);

  const fast = modelDescriptorFromName('Fast');
  assert.equal(fast?.detail, '快速响应');
  assert.equal(fast?.isDefault, false);
  assert.equal(fast?.isReasoning, true);
  assert.equal(fast?.defaultEffort, 'medium');
  assert.equal(fast?.supportsDisabled, true);
  assert.deepEqual(fast?.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);

  const flash = modelDescriptorFromName('Qwen3.8-Flash');
  assert.equal(flash?.detail, '快速响应');
  const pro = modelDescriptorFromName('DeepSeek-V4-Pro');
  assert.equal(pro?.detail, '推理模型');
  assert.equal(modelDescriptorFromName('   '), undefined);
});

test('deduplicates model names while preserving account order', () => {
  const names = ['GLM-5.4', 'Auto', 'GLM-5.4', '  Fast  ', '', 'Kimi-K3.1-Pro'];
  assert.deepEqual(descriptorsFromModelNames(names).map((model) => model.id), [
    'GLM-5.4',
    'Auto',
    'Fast',
    'Kimi-K3.1-Pro',
  ]);
  assert.deepEqual(
    catalogToDescriptors(['Ultimate', 'Fast']).map((model) => model.name),
    ['Ultimate', 'Fast'],
  );
});

test('provides a built-in fallback model list', () => {
  assert.deepEqual(fallbackModelNames(), [...FALLBACK_MODEL_NAMES]);
  assert.deepEqual(fallbackModelDescriptors().map((model) => model.id), [
    'Auto',
    'Ultimate',
    'Fast',
    'Efficient',
  ]);
  const defaults = descriptorOrDefaults({ id: 'x', name: 'X', maxInputTokens: 0, maxOutputTokens: 0, imageInput: false });
  assert.equal(defaults.maxInputTokens, 114_688);
  assert.equal(defaults.maxOutputTokens, 8_192);
  assert.equal(defaults.imageInput, false);
  assert.equal(defaults.toolCalling, true);
});

test('formats token counts and credit billing labels', () => {
  assert.equal(formatTokenCount(1_000_000), '1M');
  assert.equal(formatTokenCount(1_500_000), '1.5M');
  assert.equal(formatTokenCount(200_000), '200K');
  assert.equal(formatTokenCount(500), '500');
  assert.equal(isModelFree({ priceFactor: 0 }), true);
  assert.equal(isModelFree({ isFree: true }), true);
  assert.equal(isModelFree({ isFree: true, priceFactor: 0.5 }), false);
  assert.equal(isModelFree({}), false);
  assert.equal(formatBillingLabel({ priceFactor: 0 }), '免费（Qoder CLI）');
  assert.equal(formatBillingLabel({ isFree: true }), '免费（Qoder CLI）');
  assert.equal(formatBillingLabel({ priceFactor: 0.5 }), '0.5x');
  assert.equal(formatBillingLabel({}), '计费未提供');
});

test('sends the maximum advertised context window by default', () => {
  const descriptor = modelDescriptorFromName('Fast');
  assert.deepEqual(buildModelQueryOptions(descriptor), {
    model: 'Fast',
    extraArgs: { 'context-window': '1000000' },
  });
  assert.deepEqual(buildModelQueryOptions(descriptor, { reasoningEffort: 'auto' }), {
    model: 'Fast',
    extraArgs: { 'context-window': '1000000' },
  });
});

test('honors context overrides only when advertised and supports default/maximum policies', () => {
  const descriptor = {
    ...modelDescriptorFromName('Fast'),
    availableContextWindows: [200_000, 400_000, 1_000_000],
    defaultContextWindow: 200_000,
    maxContextWindow: 1_000_000,
  };
  assert.deepEqual(buildModelQueryOptions(descriptor, {
    contextWindow: 400_000,
    contextWindowPolicy: 'maximum',
  }).extraArgs, { 'context-window': '400000' });

  assert.deepEqual(buildModelQueryOptions(descriptor, {
    contextWindow: 300_000,
    contextWindowPolicy: 'default',
  }).extraArgs, { 'context-window': '200000' });

  assert.deepEqual(buildModelQueryOptions(descriptor, {
    contextWindowPolicy: 'maximum',
  }).extraArgs, { 'context-window': '1000000' });

  const noContextMetadata = {
    id: 'Auto',
    name: 'Auto',
    maxInputTokens: 114_688,
    maxOutputTokens: 8_192,
    imageInput: false,
  };
  assert.deepEqual(buildModelQueryOptions(noContextMetadata), { model: 'Auto', extraArgs: {} });
});

test('only sends reasoning efforts supported by the selected model', () => {
  const fast = modelDescriptorFromName('Fast');
  assert.deepEqual(buildModelQueryOptions(fast, { reasoningEffort: 'high' }).extraArgs, {
    'context-window': '1000000',
    'reasoning-effort': 'high',
  });
  assert.deepEqual(buildModelQueryOptions(fast, { reasoningEffort: 'off' }).extraArgs, {
    'context-window': '1000000',
    'reasoning-effort': 'off',
  });

  const auto = modelDescriptorFromName('Auto');
  assert.deepEqual(buildModelQueryOptions(auto, { reasoningEffort: 'max' }).extraArgs, {
    'context-window': '1000000',
  });
  assert.deepEqual(buildModelQueryOptions(auto, { reasoningEffort: 'off' }).extraArgs, {
    'context-window': '1000000',
  });

  const restricted = {
    id: 'restricted',
    name: 'Restricted',
    maxInputTokens: 100,
    maxOutputTokens: 20,
    imageInput: false,
    maxContextWindow: 256_000,
    efforts: ['low'],
    supportsDisabled: false,
  };
  assert.deepEqual(buildModelQueryOptions(restricted, { reasoningEffort: 'max' }).extraArgs, {
    'context-window': '256000',
  });
  assert.deepEqual(buildModelQueryOptions(restricted, { reasoningEffort: 'off' }).extraArgs, {
    'context-window': '256000',
  });
});

test('maps descriptors into selectable VS Code model information', () => {
  const descriptor = modelDescriptorFromName('Qwen3.8-Max');
  const info = descriptorToInformation(descriptor, { maxTools: 32 });
  assert.equal(info.id, 'Qwen3.8-Max');
  assert.equal(info.name, 'Qwen3.8-Max');
  assert.equal(info.isUserSelectable, true);
  assert.equal(info.isBYOK, true);
  assert.equal(info.capabilities.toolCalling, 32);
  assert.equal(info.capabilities.imageInput, true);
  assert.equal(descriptorToInformation({ ...descriptor, toolCalling: false }, { maxTools: 32 }).capabilities.toolCalling, false);
});
