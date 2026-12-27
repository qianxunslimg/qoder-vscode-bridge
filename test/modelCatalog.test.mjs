import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_OUTPUT_TOKENS,
  FALLBACK_MODEL_NAMES,
  buildModelQueryOptions,
  catalogToDescriptors,
  descriptorOrDefaults,
  descriptorsFromMetadata,
  descriptorsFromModelNames,
  effectiveInputTokens,
  fallbackModelDescriptors,
  fallbackModelNames,
  formatBillingLabel,
  formatTokenCount,
  isModelFree,
  maxReasoningEffort,
  modelDescriptorFromMetadata,
  modelDescriptorFromName,
  resolveContextWindow,
  resolveReasoningEffort,
} from '../out/modelCatalog.js';
import { descriptorToInformation } from '../out/modelInformation.js';

const rawModel = {
  value: 'gmodel',
  modelId: 'gmodel',
  displayName: 'GLM-5.3',
  descriptionEn: 'General reasoning model',
  isVl: true,
  isReasoning: true,
  priceFactor: 0.8,
  maxInputTokens: 180_000,
  availableContextWindows: [1_000_000, 200_000, 400_000, 400_000],
  defaultContextWindow: 200_000,
  efforts: ['high', 'auto', 'low', 'max'],
  defaultEffort: 'high',
  supportsDisabled: true,
  isDefault: true,
  tags: ['reasoning'],
};

test('builds honest generic descriptors from qodercli model names', () => {
  const auto = modelDescriptorFromName(' Auto ');
  assert.ok(auto);
  assert.equal(auto.id, 'Auto');
  assert.equal(auto.detail, '自动选择');
  assert.equal(auto.isDefault, true);
  assert.equal(auto.isReasoning, undefined);
  assert.equal(auto.maxContextWindow, undefined);
  assert.equal(auto.defaultContextWindow, undefined);
  assert.equal(auto.maxInputTokens, 191_808);
  assert.equal(auto.maxOutputTokens, DEFAULT_OUTPUT_TOKENS);
  assert.equal(auto.maxInputTokens + auto.maxOutputTokens, 200_000);
  assert.equal(auto.imageInput, true);
  assert.equal(auto.toolCalling, true);
  assert.deepEqual(auto.tags, ['qoder', 'cli']);

  const fast = modelDescriptorFromName('Fast');
  assert.equal(fast?.detail, 'Qoder 模型');
  assert.equal(fast?.isDefault, false);
  assert.equal(fast?.efforts, undefined);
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

test('parses real qodercli SDK model metadata without inventing values', () => {
  const descriptor = modelDescriptorFromMetadata(rawModel);
  assert.ok(descriptor);
  assert.equal(descriptor.id, 'gmodel');
  assert.equal(descriptor.name, 'GLM-5.3');
  assert.equal(descriptor.description, 'General reasoning model');
  assert.equal(descriptor.maxInputTokens, 180_000);
  assert.equal(descriptor.maxOutputTokens, 8_192);
  assert.equal(descriptor.maxContextWindow, 1_000_000);
  assert.equal(descriptor.defaultContextWindow, 200_000);
  assert.deepEqual(descriptor.availableContextWindows, [200_000, 400_000, 1_000_000]);
  assert.equal(descriptor.imageInput, true);
  assert.equal(descriptor.isFree, false);
  assert.equal(descriptor.priceFactor, 0.8);
  assert.equal(descriptor.isReasoning, true);
  assert.deepEqual(descriptor.efforts, ['high', 'low', 'max']);
  assert.equal(descriptor.defaultEffort, 'high');
  assert.equal(descriptor.supportsDisabled, true);
  assert.equal(descriptor.isDefault, true);
  assert.deepEqual(descriptor.tags, ['reasoning']);
  assert.match(descriptor.detail, /0\.8x/);
  assert.match(descriptor.detail, /max 1M/);
  assert.match(descriptor.detail, /reasoning/);
  assert.match(descriptor.tooltip, /Context window: up to 1M/);
  assert.match(descriptor.tooltip, /Default context: 200K/);

  const derivedInput = modelDescriptorFromMetadata({
    value: 'x',
    isVl: false,
    priceFactor: 0,
    maxOutputTokens: 4_000,
    maxContextWindow: 300_000,
    description: 'fallback description',
  });
  assert.equal(derivedInput?.maxInputTokens, 296_000);
  assert.equal(derivedInput?.maxContextWindow, 300_000);
  assert.equal(derivedInput?.imageInput, false);
  assert.equal(derivedInput?.isFree, true);
  assert.equal(derivedInput?.isReasoning, false);
  assert.equal(derivedInput?.description, 'fallback description');

  assert.equal(modelDescriptorFromMetadata({ value: 'disabled', isEnabled: false }), undefined);
  assert.equal(modelDescriptorFromMetadata({ value: '   ' }), undefined);
  assert.equal(modelDescriptorFromMetadata(null), undefined);
});

test('parses metadata collections, skips disabled entries, and deduplicates ids', () => {
  const entries = descriptorsFromMetadata({
    models: [
      rawModel,
      { ...rawModel, displayName: 'Duplicate' },
      { value: 'disabled', displayName: 'Disabled', isEnabled: false },
      { value: 'eff', displayName: 'Efficient', priceFactor: 0, isFree: true, maxInputTokens: 200_000 },
    ],
  });
  assert.deepEqual(entries.map((model) => model.id), ['gmodel', 'eff']);
  assert.equal(entries[0].name, 'GLM-5.3');
  assert.equal(entries[1].isFree, true);
  assert.deepEqual(descriptorsFromMetadata(null), []);
  assert.deepEqual(descriptorsFromMetadata([{ isEnabled: false }]), []);
});

test('provides a built-in fallback model list without hardcoded per-model limits', () => {
  assert.deepEqual(fallbackModelNames(), [...FALLBACK_MODEL_NAMES]);
  assert.deepEqual(fallbackModelDescriptors().map((model) => model.id), [
    'Auto',
    'Ultimate',
    'Fast',
    'Efficient',
  ]);
  for (const model of fallbackModelDescriptors()) {
    assert.equal(model.maxContextWindow, undefined);
    assert.equal(model.defaultContextWindow, undefined);
    assert.equal(model.availableContextWindows, undefined);
    assert.equal(model.efforts, undefined);
    assert.equal(model.maxInputTokens + model.maxOutputTokens, 200_000);
  }
  const defaults = descriptorOrDefaults({
    id: 'x',
    name: 'X',
    maxInputTokens: 0,
    maxOutputTokens: 0,
    imageInput: false,
  });
  assert.equal(defaults.maxInputTokens, 191_808);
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

test('resolves the highest supported reasoning effort without picking auto or disabled modes', () => {
  assert.equal(maxReasoningEffort(['low', 'high', 'max']), 'max');
  assert.equal(maxReasoningEffort(['low', 'xhigh', 'high']), 'xhigh');
  assert.equal(maxReasoningEffort(['off', 'auto', 'medium', 'low']), 'medium');
  assert.equal(maxReasoningEffort(['disabled', 'none', 'high']), 'high');
  assert.equal(maxReasoningEffort(['auto', 'custom']), 'custom');
  assert.equal(maxReasoningEffort(['auto', 'off']), undefined);
  assert.equal(maxReasoningEffort([]), undefined);
  assert.equal(maxReasoningEffort(undefined), undefined);

  const descriptor = modelDescriptorFromMetadata(rawModel);
  assert.ok(descriptor);
  assert.equal(resolveReasoningEffort(descriptor), 'max');
  assert.equal(resolveReasoningEffort(descriptor, { reasoningEffort: 'auto' }), 'max');
  assert.equal(resolveReasoningEffort(descriptor, { reasoningEffort: 'low' }), 'low');
  assert.equal(resolveReasoningEffort({
    id: 'defaulted',
    name: 'Defaulted',
    maxInputTokens: 1_000,
    maxOutputTokens: 100,
    imageInput: false,
    defaultEffort: 'high',
  }), 'high');
  assert.equal(resolveReasoningEffort({
    id: 'plain',
    name: 'Plain',
    maxInputTokens: 1_000,
    maxOutputTokens: 100,
    imageInput: false,
  }), undefined);
});

test('resolves effective context windows from metadata, overrides, and policies', () => {
  const descriptor = modelDescriptorFromMetadata(rawModel);
  assert.ok(descriptor);

  assert.equal(resolveContextWindow(descriptor), 1_000_000);
  assert.equal(effectiveInputTokens(descriptor), 991_808);
  assert.equal(resolveContextWindow(descriptor, { contextWindowPolicy: 'default' }), 200_000);
  assert.equal(
    effectiveInputTokens(descriptor, { contextWindowPolicy: 'default' }),
    191_808,
  );

  // Explicit overrides are always honored, even when not advertised by the model.
  assert.equal(resolveContextWindow(descriptor, {
    contextWindow: 300_000,
    contextWindowPolicy: 'default',
  }), 300_000);
  assert.equal(effectiveInputTokens(descriptor, { contextWindow: 300_000 }), 291_808);

  // Without metadata, the effective context is derived from input + output tokens (200K, not 123K).
  const named = modelDescriptorFromName('Fast');
  assert.equal(resolveContextWindow(named), 200_000);
  assert.equal(effectiveInputTokens(named), 191_808);
});

test('builds query options with explicit context overrides and supported efforts', () => {
  const descriptor = modelDescriptorFromMetadata(rawModel);
  assert.ok(descriptor);
  assert.deepEqual(buildModelQueryOptions(descriptor), {
    model: 'gmodel',
    extraArgs: { 'context-window': '1000000', 'reasoning-effort': 'max' },
  });
  assert.deepEqual(buildModelQueryOptions(descriptor, { reasoningEffort: 'auto' }), {
    model: 'gmodel',
    extraArgs: { 'context-window': '1000000', 'reasoning-effort': 'max' },
  });
  assert.deepEqual(buildModelQueryOptions(descriptor, {
    contextWindow: 300_000,
    contextWindowPolicy: 'default',
    reasoningEffort: 'high',
  }).extraArgs, {
    'context-window': '300000',
    'reasoning-effort': 'high',
  });
  assert.deepEqual(buildModelQueryOptions(descriptor, {
    contextWindowPolicy: 'default',
    reasoningEffort: 'off',
  }).extraArgs, {
    'context-window': '200000',
    'reasoning-effort': 'off',
  });
  assert.deepEqual(buildModelQueryOptions(descriptor, { reasoningEffort: 'xhigh' }).extraArgs, {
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
  assert.deepEqual(buildModelQueryOptions(restricted, { reasoningEffort: 'low' }).extraArgs, {
    'context-window': '256000',
    'reasoning-effort': 'low',
  });
  assert.deepEqual(buildModelQueryOptions(restricted).extraArgs, {
    'context-window': '256000',
    'reasoning-effort': 'low',
  });

  const named = modelDescriptorFromName('Auto');
  assert.deepEqual(buildModelQueryOptions(named), {
    model: 'Auto',
    extraArgs: { 'context-window': '200000' },
  });
  assert.deepEqual(buildModelQueryOptions({
    id: 'defaulted',
    name: 'Defaulted',
    maxInputTokens: 1_000,
    maxOutputTokens: 100,
    imageInput: false,
    defaultEffort: 'high',
  }, { reasoningEffort: 'auto' }).extraArgs, {
    'context-window': '1100',
    'reasoning-effort': 'high',
  });
});

test('maps descriptors into VS Code model information with effective context and schema', () => {
  const descriptor = modelDescriptorFromMetadata(rawModel);
  assert.ok(descriptor);
  const info = descriptorToInformation(descriptor, {
    maxTools: 32,
    selection: { contextWindow: 400_000, reasoningEffort: 'high' },
  });
  assert.equal(info.id, 'gmodel');
  assert.equal(info.qoderId, 'gmodel');
  assert.equal(info.name, 'GLM-5.3');
  assert.equal(info.family, 'qoder-agent');
  assert.equal(info.isUserSelectable, true);
  assert.equal(info.isBYOK, true);
  assert.equal(info.capabilities.toolCalling, 32);
  assert.equal(info.capabilities.imageInput, true);
  assert.equal(info.maxContextWindowTokens, 400_000);
  assert.equal(info.maxContextWindow, 400_000);
  assert.equal(info.maxInputTokens, 391_808);
  assert.equal(info.maxOutputTokens, 8_192);
  assert.equal(info.configurationSchema?.properties.contextWindow?.type, 'number');
  assert.equal(info.configurationSchema?.properties.contextWindow?.title, '上下文窗口');
  assert.deepEqual(info.configurationSchema?.properties.contextWindow?.enum, [
    200_000,
    400_000,
    1_000_000,
  ]);
  assert.deepEqual(info.configurationSchema?.properties.contextWindow?.enumItemLabels, [
    '200K',
    '400K',
    '1M',
  ]);
  assert.equal(info.configurationSchema?.properties.contextWindow?.default, 400_000);
  assert.equal(info.configurationSchema?.properties.contextWindow?.group, 'tokens');
  assert.deepEqual(info.configurationSchema?.properties.reasoningEffort?.enum, [
    'auto',
    'high',
    'low',
    'max',
    'off',
  ]);
  assert.equal(info.configurationSchema?.properties.reasoningEffort?.default, 'high');
  assert.equal(info.configurationSchema?.properties.reasoningEffort?.group, 'navigation');

  const defaultInfo = descriptorToInformation(descriptor);
  assert.equal(defaultInfo.maxContextWindowTokens, 1_000_000);
  assert.equal(defaultInfo.maxInputTokens, 991_808);
  assert.equal(defaultInfo.configurationSchema?.properties.contextWindow?.default, 1_000_000);
  assert.equal(defaultInfo.configurationSchema?.properties.reasoningEffort?.default, 'max');
  assert.equal(
    defaultInfo.configurationSchema?.properties.reasoningEffort?.enumItemLabels?.[0],
    '默认（最大：max）',
  );

  const lowerEffortInfo = descriptorToInformation({
    ...descriptor,
    efforts: ['high', 'low'],
    defaultEffort: 'low',
  });
  assert.equal(lowerEffortInfo.configurationSchema?.properties.reasoningEffort?.default, 'high');

  const defaultedInfo = descriptorToInformation({
    ...descriptor,
    efforts: [],
    defaultEffort: 'high',
  });
  assert.equal(defaultedInfo.configurationSchema?.properties.reasoningEffort?.default, 'high');

  const policyInfo = descriptorToInformation(descriptor, {
    selection: { contextWindowPolicy: 'default' },
  });
  assert.equal(policyInfo.maxContextWindowTokens, 200_000);
  assert.equal(policyInfo.maxInputTokens, 191_808);
  assert.equal(policyInfo.configurationSchema?.properties.contextWindow?.default, 200_000);
  assert.equal(policyInfo.configurationSchema?.properties.reasoningEffort?.default, 'max');

  const explicitInfo = descriptorToInformation(descriptor, {
    selection: { contextWindow: 300_000 },
  });
  assert.equal(explicitInfo.maxContextWindowTokens, 300_000);
  assert.equal(explicitInfo.maxInputTokens, 291_808);
  assert.deepEqual(explicitInfo.configurationSchema?.properties.contextWindow?.enum, [
    200_000,
    300_000,
    400_000,
    1_000_000,
  ]);

  const singleOption = descriptorToInformation({
    id: 'simple',
    name: 'Simple',
    maxInputTokens: 191_808,
    maxOutputTokens: 8_192,
    maxContextWindow: 200_000,
    defaultContextWindow: 200_000,
    availableContextWindows: [200_000],
    imageInput: false,
  });
  assert.equal(singleOption.maxContextWindowTokens, 200_000);
  assert.equal(singleOption.maxInputTokens, 191_808);
  assert.equal('configurationSchema' in singleOption, false);

  const named = modelDescriptorFromName('Qwen3.8-Max');
  const namedInfo = descriptorToInformation(named, { maxTools: 32 });
  assert.equal(namedInfo.maxContextWindowTokens, 200_000);
  assert.equal(namedInfo.maxInputTokens, 191_808);
  assert.equal(namedInfo.capabilities.imageInput, true);
  assert.equal('configurationSchema' in namedInfo, false);
  const namedOverride = descriptorToInformation(named, {
    selection: { reasoningEffort: 'high', contextWindow: 300_000 },
  });
  assert.equal(namedOverride.maxContextWindowTokens, 300_000);
  assert.equal(namedOverride.maxInputTokens, 291_808);
  assert.deepEqual(namedOverride.configurationSchema?.properties.reasoningEffort?.enum, ['auto', 'high']);
  assert.equal(namedOverride.configurationSchema?.properties.reasoningEffort?.default, 'high');
  assert.equal(
    descriptorToInformation({ ...descriptor, toolCalling: false }, { maxTools: 32 }).capabilities.toolCalling,
    false,
  );
});
