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

export const DEFAULT_OUTPUT_TOKENS = 8_192;
const FALLBACK_CONTEXT_WINDOW = 200_000;
const FALLBACK_INPUT_TOKENS = FALLBACK_CONTEXT_WINDOW - DEFAULT_OUTPUT_TOKENS;

export const FALLBACK_MODEL_NAMES = ['Auto', 'Ultimate', 'Fast', 'Efficient'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const text = stringValue(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

function contextWindowList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const item of value) {
    const parsed = positiveNumber(item);
    if (parsed === undefined || seen.has(parsed)) continue;
    seen.add(parsed);
    result.push(parsed);
  }
  result.sort((left, right) => left - right);
  return result;
}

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

function detailForMetadata(
  name: string,
  model: { isFree?: boolean; priceFactor?: number; maxContextWindow?: number; efforts?: readonly string[]; isReasoning?: boolean },
): string {
  const parts = ['Qoder'];
  const billing = formatBillingLabel(model);
  if (billing !== '计费未提供') parts.push(billing);
  if (model.maxContextWindow) parts.push(`max ${formatTokenCount(model.maxContextWindow)}`);
  if (model.isReasoning || (model.efforts?.length ?? 0) > 0) parts.push('reasoning');
  return parts.join(' · ') || name;
}

function tooltipForMetadata(
  name: string,
  id: string,
  model: { maxContextWindow?: number; defaultContextWindow?: number; description?: string },
): string {
  const lines = [`${name} (${id})`];
  if (model.description) lines.push(model.description);
  if (model.maxContextWindow) {
    lines.push(`Context window: up to ${formatTokenCount(model.maxContextWindow)}`);
  }
  if (model.defaultContextWindow) {
    lines.push(`Default context: ${formatTokenCount(model.defaultContextWindow)}`);
  }
  return lines.join('\n');
}

export function modelDescriptorFromMetadata(raw: unknown): QoderModelDescriptor | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.isEnabled === false) return undefined;
  const id = stringValue(raw.value) ?? stringValue(raw.modelId);
  if (!id) return undefined;
  const name = stringValue(raw.displayName) ?? stringValue(raw.name) ?? id;
  const output = positiveNumber(raw.maxOutputTokens) ?? DEFAULT_OUTPUT_TOKENS;
  const contextWindows = contextWindowList(raw.availableContextWindows);
  const maxFromList = contextWindows.length > 0 ? contextWindows[contextWindows.length - 1] : undefined;
  const explicitMaxContext = positiveNumber(raw.maxContextWindow);
  const maxContextWindow = explicitMaxContext ?? maxFromList;
  const defaultContextWindow = positiveNumber(raw.defaultContextWindow);
  const explicitMaxInput = positiveNumber(raw.maxInputTokens);
  const maxInputTokens = explicitMaxInput
    ?? (maxContextWindow !== undefined ? Math.max(1, maxContextWindow - output) : FALLBACK_INPUT_TOKENS);
  const rawPrice = typeof raw.priceFactor === 'number' && Number.isFinite(raw.priceFactor) && raw.priceFactor >= 0
    ? raw.priceFactor
    : undefined;
  const isFree = isModelFree({ isFree: raw.isFree === true, priceFactor: rawPrice });
  const efforts = stringList(raw.efforts).filter((effort) => effort !== 'auto');
  const defaultEffort = stringValue(raw.defaultEffort);
  const description = stringValue(raw.descriptionEn) ?? stringValue(raw.description);
  const tags = stringList(raw.tags);
  const isReasoning = raw.isReasoning === true || efforts.length > 0;
  const descriptorBase = {
    id,
    name,
    description,
    detail: detailForMetadata(name, { isFree, priceFactor: rawPrice, maxContextWindow, efforts, isReasoning }),
    tooltip: tooltipForMetadata(name, id, { maxContextWindow, defaultContextWindow, description }),
    maxInputTokens,
    maxOutputTokens: output,
    maxContextWindow,
    defaultContextWindow,
    availableContextWindows: contextWindows.length > 0 ? contextWindows : undefined,
    imageInput: raw.isVl === true,
    toolCalling: true,
    isDefault: raw.isDefault === true,
    isFree,
    isReasoning,
    efforts,
    defaultEffort,
    supportsDisabled: raw.supportsDisabled === true,
    priceFactor: rawPrice,
    tags: tags.length > 0 ? tags : undefined,
  };
  return descriptorBase;
}

export function descriptorsFromMetadata(entries: unknown): QoderModelDescriptor[] {
  const list = Array.isArray(entries)
    ? entries
    : (isRecord(entries) && Array.isArray(entries.models) ? entries.models : []);
  const descriptors: QoderModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const descriptor = modelDescriptorFromMetadata(entry);
    if (!descriptor || seen.has(descriptor.id)) continue;
    seen.add(descriptor.id);
    descriptors.push(descriptor);
  }
  return descriptors;
}

export function modelDescriptorFromName(rawName: string): QoderModelDescriptor | undefined {
  const name = normalizeModelName(rawName);
  if (!name) return undefined;
  const lower = name.toLowerCase();
  const isAuto = lower === 'auto';
  return {
    id: name,
    name,
    description: 'Qoder model through qodercli',
    detail: isAuto ? '自动选择' : 'Qoder 模型',
    tooltip: `Qoder ${name} (qodercli)`,
    maxInputTokens: FALLBACK_INPUT_TOKENS,
    maxOutputTokens: DEFAULT_OUTPUT_TOKENS,
    imageInput: true,
    toolCalling: true,
    isDefault: isAuto,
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

function requestedContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export function maxReasoningEffort(efforts: readonly string[] | undefined): string | undefined {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
  const order = ['max', 'xhigh', 'high', 'medium', 'low'];
  let best: string | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const raw of efforts) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (!value) continue;
    const lower = value.toLowerCase();
    if (lower === 'auto' || lower === 'off' || lower === 'disabled' || lower === 'none') continue;
    const known = order.indexOf(lower);
    const rank = known >= 0 ? known : order.length;
    if (rank < bestRank) {
      bestRank = rank;
      best = value;
    }
  }
  return best;
}

export function resolveReasoningEffort(
  descriptor: QoderModelDescriptor,
  options: ModelSelectionOptions = {},
): string | undefined {
  const requested = typeof options.reasoningEffort === 'string'
    ? options.reasoningEffort.trim()
    : '';
  if (requested && requested !== 'auto') {
    return requested;
  }
  const highest = maxReasoningEffort(descriptor.efforts);
  if (highest) return highest;
  const fallback = typeof descriptor.defaultEffort === 'string'
    ? descriptor.defaultEffort.trim()
    : '';
  if (fallback && !['auto', 'none', 'disabled'].includes(fallback.toLowerCase())) return fallback;
  return undefined;
}

function supportsReasoningEffort(descriptor: QoderModelDescriptor, effort: string): boolean {
  const lower = effort.toLowerCase();
  if (lower === 'off') {
    return descriptor.supportsDisabled === true
      || descriptor.efforts?.some((value) => value.trim().toLowerCase() === 'off') === true;
  }
  if (descriptor.efforts === undefined) return true;
  return descriptor.efforts.some((value) => value.trim().toLowerCase() === lower);
}

export function resolveContextWindow(
  descriptor: QoderModelDescriptor,
  options: ModelSelectionOptions = {},
): number | undefined {
  const requested = requestedContextWindow(options.contextWindow);
  if (requested !== undefined) {
    return requested;
  }
  const available = descriptor.availableContextWindows;
  const availableMax = Array.isArray(available) && available.length > 0
    ? available.reduce((max, value) => (Number.isFinite(value) && value > max ? value : max), 0)
    : undefined;
  const maximum = positiveNumber(descriptor.maxContextWindow)
    ?? (availableMax && availableMax > 0 ? Math.floor(availableMax) : undefined)
    ?? positiveNumber(descriptor.defaultContextWindow)
    ?? positiveNumber(descriptor.maxInputTokens + descriptor.maxOutputTokens);
  if (options.contextWindowPolicy === 'default') {
    return positiveNumber(descriptor.defaultContextWindow) ?? maximum;
  }
  return maximum;
}

export function effectiveInputTokens(
  descriptor: QoderModelDescriptor,
  options: ModelSelectionOptions = {},
): number {
  const contextWindow = resolveContextWindow(descriptor, options);
  if (contextWindow === undefined) {
    return descriptor.maxInputTokens > 0 ? descriptor.maxInputTokens : FALLBACK_INPUT_TOKENS;
  }
  const output = descriptor.maxOutputTokens > 0 ? descriptor.maxOutputTokens : DEFAULT_OUTPUT_TOKENS;
  return Math.max(1, contextWindow - output);
}

export function buildModelQueryOptions(
  descriptor: QoderModelDescriptor,
  options: ModelSelectionOptions = {},
): QoderModelQueryOptions {
  const extraArgs: Record<string, string> = {};
  const contextWindow = resolveContextWindow(descriptor, options);
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    extraArgs['context-window'] = String(Math.floor(contextWindow));
  }

  const requestedEffort = typeof options.reasoningEffort === 'string'
    ? options.reasoningEffort.trim()
    : '';
  let effort: string | undefined;
  if (requestedEffort && requestedEffort !== 'auto') {
    effort = supportsReasoningEffort(descriptor, requestedEffort) ? requestedEffort : undefined;
  } else {
    const resolved = resolveReasoningEffort(descriptor);
    effort = resolved && supportsReasoningEffort(descriptor, resolved) ? resolved : undefined;
  }
  if (effort) {
    extraArgs['reasoning-effort'] = effort;
  }

  return { model: descriptor.id, extraArgs };
}

export function descriptorOrDefaults(descriptor: QoderModelDescriptor): QoderModelDescriptor {
  return {
    ...descriptor,
    maxInputTokens: descriptor.maxInputTokens || FALLBACK_INPUT_TOKENS,
    maxOutputTokens: descriptor.maxOutputTokens || DEFAULT_OUTPUT_TOKENS,
    imageInput: descriptor.imageInput !== false,
    toolCalling: descriptor.toolCalling ?? true,
  };
}
