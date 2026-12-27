import type * as vscode from 'vscode';
import {
  DEFAULT_OUTPUT_TOKENS,
  formatTokenCount,
  effectiveInputTokens,
  maxReasoningEffort,
  resolveContextWindow,
  type ModelSelectionOptions,
  type QoderModelDescriptor,
} from './modelCatalog.js';

export interface ModelConfigurationProperty {
  readonly type: 'string' | 'number' | 'boolean';
  readonly title?: string;
  readonly enum?: readonly (string | number)[];
  readonly enumItemLabels?: readonly string[];
  readonly enumDescriptions?: readonly string[];
  readonly default?: string | number | boolean;
  readonly group?: string;
}

export interface ModelConfigurationSchema {
  readonly properties: Record<string, ModelConfigurationProperty>;
}

/**
 * The extra metadata is consumed by newer VS Code model pickers.
 * It is not present in the VS Code 1.106 type definitions used to build the
 * extension, so keep it in our local provider type and populate it safely.
 */
export interface QoderModelInformation
  extends vscode.LanguageModelChatInformation {
  readonly qoderId: string;
  readonly description?: string;
  readonly maxContextWindow?: number;
  readonly maxContextWindowTokens?: number;
  readonly defaultContextWindow?: number;
  readonly availableContextWindows?: readonly number[];
  readonly isDefault?: boolean;
  readonly isFree?: boolean;
  readonly isReasoning?: boolean;
  readonly efforts?: readonly string[];
  readonly defaultEffort?: string;
  readonly supportsDisabled?: boolean;
  readonly priceFactor?: number;
  readonly tags?: readonly string[];
  readonly configurationSchema?: ModelConfigurationSchema;
  readonly isBYOK: true;
  readonly isUserSelectable: true;
}

export interface DescriptorToInformationOptions {
  readonly maxTools?: number;
  readonly selection?: ModelSelectionOptions;
}

const EFFORT_LABELS: Record<string, string> = {
  auto: '默认（最大）',
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};

function effortLabel(effort: string, defaultEffort?: string): string {
  if (effort === 'auto') {
    return defaultEffort ? `默认（最大：${defaultEffort}）` : EFFORT_LABELS.auto;
  }
  return EFFORT_LABELS[effort] ?? effort;
}

function effortDescription(effort: string, defaultEffort?: string): string {
  if (effort === 'auto') {
    return defaultEffort
      ? `使用默认推理强度（默认选择最高可用等级：${defaultEffort}）`
      : '使用模型默认推理强度';
  }
  if (effort === 'off') return '关闭推理强度设置';
  return `推理强度设为 ${effort}`;
}

function descriptorDefaultEffort(descriptor: QoderModelDescriptor): string | undefined {
  const highest = maxReasoningEffort(descriptor.efforts);
  if (highest) return highest;
  const fallback = descriptor.defaultEffort?.trim();
  if (fallback && fallback !== 'auto') return fallback;
  return undefined;
}

function configurationSchemaFor(
  descriptor: QoderModelDescriptor,
  effectiveContext: number | undefined,
  selection: ModelSelectionOptions,
): ModelConfigurationSchema | undefined {
  const properties: Record<string, ModelConfigurationProperty> = {};

  const contextCandidates = new Set<number>();
  for (const window of descriptor.availableContextWindows ?? []) {
    if (Number.isFinite(window) && window > 0) contextCandidates.add(Math.floor(window));
  }
  if (descriptor.defaultContextWindow && descriptor.defaultContextWindow > 0) {
    contextCandidates.add(Math.floor(descriptor.defaultContextWindow));
  }
  if (effectiveContext && effectiveContext > 0) {
    contextCandidates.add(Math.floor(effectiveContext));
  }
  const contextOptions = [...contextCandidates].sort((left, right) => left - right);
  if (contextOptions.length > 1) {
    properties.contextWindow = {
      type: 'number',
      title: '上下文窗口',
      enum: contextOptions,
      enumItemLabels: contextOptions.map((value) => formatTokenCount(value)),
      enumDescriptions: contextOptions.map((value) => {
        if (descriptor.defaultContextWindow === value) return '模型默认上下文窗口';
        if (descriptor.maxContextWindow === value) return '模型最大上下文窗口';
        return `上下文窗口 ${formatTokenCount(value)}`;
      }),
      default: effectiveContext && contextOptions.includes(effectiveContext)
        ? effectiveContext
        : contextOptions[contextOptions.length - 1],
      group: 'tokens',
    };
  }

  const effortCandidates = ['auto'];
  for (const effort of descriptor.efforts ?? []) {
    if (effort && effort !== 'auto' && !effortCandidates.includes(effort)) effortCandidates.push(effort);
  }
  if (descriptor.defaultEffort
    && descriptor.defaultEffort !== 'auto'
    && !effortCandidates.includes(descriptor.defaultEffort)) {
    effortCandidates.push(descriptor.defaultEffort);
  }
  if ((descriptor.supportsDisabled === true || descriptor.efforts?.includes('off') === true)
    && !effortCandidates.includes('off')) {
    effortCandidates.push('off');
  }
  const overrideEffort = selection.reasoningEffort?.trim();
  if (overrideEffort && overrideEffort !== 'auto'
    && descriptor.efforts === undefined
    && !effortCandidates.includes(overrideEffort)) {
    effortCandidates.push(overrideEffort);
  }
  if (effortCandidates.length > 1) {
    const defaultEffort = descriptorDefaultEffort(descriptor);
    const explicitEffort = overrideEffort && overrideEffort !== 'auto' && effortCandidates.includes(overrideEffort)
      ? overrideEffort
      : undefined;
    const effectiveEffort = explicitEffort
      ?? (defaultEffort && effortCandidates.includes(defaultEffort) ? defaultEffort : 'auto');
    properties.reasoningEffort = {
      type: 'string',
      title: '推理强度',
      enum: effortCandidates,
      enumItemLabels: effortCandidates.map((effort) => effortLabel(effort, defaultEffort)),
      enumDescriptions: effortCandidates.map((effort) => effortDescription(effort, defaultEffort)),
      default: effectiveEffort,
      group: 'navigation',
    };
  }

  if (Object.keys(properties).length === 0) return undefined;
  return { properties };
}

export function descriptorToInformation(
  descriptor: QoderModelDescriptor,
  options: DescriptorToInformationOptions = {},
): QoderModelInformation {
  const maxTools = options.maxTools;
  const selection = options.selection ?? {};
  const toolCalling =
    descriptor.toolCalling === false
      ? false
      : maxTools !== undefined && Number.isFinite(maxTools) && maxTools > 0
        ? Math.floor(maxTools)
        : descriptor.toolCalling ?? true;
  const outputTokens = descriptor.maxOutputTokens > 0 ? descriptor.maxOutputTokens : DEFAULT_OUTPUT_TOKENS;
  const effectiveContext = resolveContextWindow(descriptor, selection);
  const maxInputTokens = effectiveInputTokens(descriptor, selection);
  const maxContextWindowTokens = effectiveContext ?? descriptor.maxContextWindow;
  const configurationSchema = configurationSchemaFor(descriptor, effectiveContext, selection);
  return {
    id: descriptor.id,
    qoderId: descriptor.id,
    name: descriptor.name,
    description: descriptor.description,
    family: 'qoder-agent',
    version: descriptor.id,
    maxInputTokens,
    maxOutputTokens: outputTokens,
    isBYOK: true,
    isUserSelectable: true,
    capabilities: {
      imageInput: descriptor.imageInput,
      // Native mode delegates host tools to VS Code. Requests without host
      // tools remain text-only.
      toolCalling,
    },
    detail: descriptor.detail,
    tooltip: descriptor.tooltip,
    maxContextWindow: maxContextWindowTokens,
    maxContextWindowTokens,
    defaultContextWindow: descriptor.defaultContextWindow,
    availableContextWindows: descriptor.availableContextWindows,
    isDefault: descriptor.isDefault,
    isFree: descriptor.isFree,
    isReasoning: descriptor.isReasoning,
    efforts: descriptor.efforts,
    defaultEffort: descriptor.defaultEffort,
    supportsDisabled: descriptor.supportsDisabled,
    priceFactor: descriptor.priceFactor,
    tags: descriptor.tags,
    ...(configurationSchema ? { configurationSchema } : {}),
  };
}
