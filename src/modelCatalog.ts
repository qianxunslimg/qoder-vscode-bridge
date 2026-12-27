import type { ContextWindowPolicy, ReasoningEffort } from './config.js';

export interface QoderModelDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly detail?: string;
  readonly tooltip?: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxContextWindow?: number;
  readonly defaultContextWindow?: number;
  readonly availableContextWindows?: readonly number[];
  readonly imageInput: boolean;
  readonly toolCalling?: boolean | number;
  readonly isDefault?: boolean;
  readonly isFree?: boolean;
  readonly isReasoning?: boolean;
  readonly efforts?: readonly string[];
  readonly defaultEffort?: string;
  readonly supportsDisabled?: boolean;
  readonly priceFactor?: number;
  readonly tags?: readonly string[];
}

export interface ModelSelectionOptions {
  readonly contextWindow?: number;
  readonly contextWindowPolicy?: ContextWindowPolicy;
  readonly reasoningEffort?: ReasoningEffort;
}

export interface QoderModelQueryOptions {
  readonly model: string;
  readonly extraArgs: Record<string, string>;
}

const DEFAULT_INPUT_TOKENS = 114_688;
const DEFAULT_OUTPUT_TOKENS = 8_192;
const MAX_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const AVAILABLE_CONTEXT_WINDOWS = [200_000, 400_000, 1_000_000] as const;
const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const FALLBACK_MODEL_NAMES = ['Auto', 'Ultimate', 'Fast', 'Efficient'] as const;

export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return String(value);
  if (value >= 1_000_000) {
    const scaled = value / 1_000_000;
    return `${Number.isInteger(scaled) ? scaled : Number(scaled.toFixed(1))}M`;
  }
  if (value >= 1_000) {
    const scaled = value / 1_000;
    return `${Number.isInteger(scaled) ? scaled : Number(scaled.toFixed(1))}K`;
  }
  return String(value);
}

export function isModelFree(model: { isFree?: boolean; priceFactor?: number }): boolean {
  if (typeof model.priceFactor === 'number' && Number.isFinite(model.priceFactor) && model.priceFactor > 0) {
    return false;
  }
  if (model.isFree === true) return true;
  return model.priceFactor === 0;
}

export function formatBillingLabel(model: { isFree?: boolean; priceFactor?: number }): string {
  if (typeof model.priceFactor === 'number' && Number.isFinite(model.priceFactor) && model.priceFactor > 0) {
    return `${model.priceFactor}x`;
  }
  if (isModelFree(model)) return '免费（Qoder CLI）';
  return '计费未提供';
}

function normalizeModelName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

export function modelDescriptorFromName(rawName: string): QoderModelDescriptor | undefined {
  const name = normalizeModelName(rawName);
  if (!name) return undefined;
  const lower = name.toLowerCase();
  const isAuto = lower === 'auto';
  const isFast = lower.includes('flash') || lower === 'fast' || lower === 'efficient';
  return {
    id: name,
    name,
    description: 'Qoder model through qodercli',
    detail: isAuto ? '自动选择' : (isFast ? '快速响应' : '推理模型'),
    tooltip: `Qoder ${name} (qodercli)`,
    maxInputTokens: DEFAULT_INPUT_TOKENS,
    maxOutputTokens: DEFAULT_OUTPUT_TOKENS,
    maxContextWindow: MAX_CONTEXT_WINDOW,
    defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
    availableContextWindows: [...AVAILABLE_CONTEXT_WINDOWS],
    imageInput: true,
    toolCalling: true,
    isDefault: isAuto,
    isReasoning: !isAuto,
    efforts: isAuto ? [] : [...DEFAULT_EFFORTS],
    defaultEffort: isAuto ? undefined : 'medium',
    supportsDisabled: !isAuto,
    tags: ['qoder', 'cli'],
  };
}

export function descriptorsFromModelNames(names: readonly string[]): QoderModelDescriptor[] {
  const descriptors: QoderModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const rawName of names) {
    const descriptor = modelDescriptorFromName(rawName);
    if (!descriptor || seen.has(descriptor.id)) continue;
    seen.add(descriptor.id);
    descriptors.push(descriptor);
  }
  return descriptors;
}

export function catalogToDescriptors(names: readonly string[]): QoderModelDescriptor[] {
  return descriptorsFromModelNames(names);
}

export function fallbackModelDescriptors(): QoderModelDescriptor[] {
  return descriptorsFromModelNames(FALLBACK_MODEL_NAMES);
}

export function fallbackModelNames(): string[] {
  return [...FALLBACK_MODEL_NAMES];
}

export function buildModelQueryOptions(
  descriptor: QoderModelDescriptor,
  options: ModelSelectionOptions = {},
): QoderModelQueryOptions {
  const extraArgs: Record<string, string> = {};
  const available = descriptor.availableContextWindows;
  const requestedContext = typeof options.contextWindow === 'number'
    && Number.isFinite(options.contextWindow)
    && options.contextWindow > 0
    ? Math.floor(options.contextWindow)
    : undefined;
  const contextAdvertised = requestedContext !== undefined
    && (available === undefined || available.includes(requestedContext));
  const policy = options.contextWindowPolicy;

  let contextWindow: number | undefined;
  if (contextAdvertised) {
    contextWindow = requestedContext;
  } else if (policy === 'default') {
    contextWindow = descriptor.defaultContextWindow ?? descriptor.maxContextWindow;
  } else if (policy === 'maximum') {
    contextWindow = descriptor.maxContextWindow
      ?? (Array.isArray(available) && available.length > 0 ? Math.max(...available) : undefined)
      ?? descriptor.defaultContextWindow;
  } else if (descriptor.maxContextWindow !== undefined) {
    contextWindow = descriptor.maxContextWindow;
  } else if (available !== undefined && available.length > 0) {
    contextWindow = Math.max(...available);
  }
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    extraArgs['context-window'] = String(Math.floor(contextWindow));
  }

  const effort = typeof options.reasoningEffort === 'string'
    ? options.reasoningEffort.trim()
    : '';
  if (effort && effort !== 'auto') {
    const supported = effort === 'off'
      ? descriptor.supportsDisabled === true || descriptor.efforts?.includes('off') === true
      : descriptor.efforts === undefined || descriptor.efforts.includes(effort);
    if (supported) {
      extraArgs['reasoning-effort'] = effort;
    }
  }

  return { model: descriptor.id, extraArgs };
}

export function descriptorOrDefaults(descriptor: QoderModelDescriptor): QoderModelDescriptor {
  return {
    ...descriptor,
    maxInputTokens: descriptor.maxInputTokens || DEFAULT_INPUT_TOKENS,
    maxOutputTokens: descriptor.maxOutputTokens || DEFAULT_OUTPUT_TOKENS,
    imageInput: descriptor.imageInput !== false,
    toolCalling: descriptor.toolCalling ?? true,
  };
}
