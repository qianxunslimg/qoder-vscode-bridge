import * as vscode from 'vscode';
import { DEFAULT_SDK_IDLE_TIMEOUT_MS } from './sdkIdleTimeout.js';

export { DEFAULT_SDK_IDLE_TIMEOUT_MS };

export const DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_NATIVE_TOOLS = 128;
export const DEFAULT_MAX_INLINE_REFERENCE_CHARS = 24_000;

export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'off';
export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'off',
];

export type ContextWindowPolicy = 'maximum' | 'default';

export interface ModelOverride {
  readonly contextWindow?: number;
  readonly contextWindowPolicy?: ContextWindowPolicy;
  readonly reasoningEffort?: ReasoningEffort;
}

export type ModelOverrides = Readonly<Record<string, ModelOverride>>;

export interface BridgeConfig {
  readonly cliPath: string;
  readonly modelOverrides: ModelOverrides;
  readonly includePartialMessages: boolean;
  readonly nativeToolLoop: boolean;
  readonly nativeToolResultTimeoutMs: number;
  readonly sdkIdleTimeoutMs: number;
  readonly debugLogging: boolean;
  readonly maxNativeTools: number;
  readonly maxInlineReferenceChars: number;
}

const SECTION = 'qoderBridge';

function boundedNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function readModelOverrides(value: unknown): ModelOverrides {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, ModelOverride> = {};
  for (const [rawModelId, rawOverride] of Object.entries(value as Record<string, unknown>)) {
    const modelId = rawModelId.trim();
    if (!modelId) continue;
    if (!rawOverride || typeof rawOverride !== 'object' || Array.isArray(rawOverride)) continue;
    const override = rawOverride as Record<string, unknown>;
    const parsed: {
      contextWindow?: number;
      contextWindowPolicy?: ContextWindowPolicy;
      reasoningEffort?: ReasoningEffort;
    } = {};
    if (
      typeof override.contextWindow === 'number'
      && Number.isFinite(override.contextWindow)
      && override.contextWindow >= 1_024
      && override.contextWindow <= 10_000_000
    ) {
      parsed.contextWindow = Math.floor(override.contextWindow);
    }
    if (
      override.contextWindowPolicy === 'maximum'
      || override.contextWindowPolicy === 'default'
    ) {
      parsed.contextWindowPolicy = override.contextWindowPolicy;
    }
    if (
      typeof override.reasoningEffort === 'string'
      && (REASONING_EFFORTS as readonly string[]).includes(override.reasoningEffort)
    ) {
      parsed.reasoningEffort = override.reasoningEffort as ReasoningEffort;
    }
    if (Object.keys(parsed).length > 0) {
      result[modelId] = parsed;
    }
  }
  return result;
}

export function readConfig(): BridgeConfig {
  const config = vscode.workspace.getConfiguration(SECTION);
  return {
    cliPath: stringValue(config.get('cliPath', '')),
    modelOverrides: readModelOverrides(config.get('modelOverrides', {})),
    includePartialMessages: booleanValue(config.get('includePartialMessages', true), true),
    nativeToolLoop: booleanValue(config.get('nativeToolLoop', true), true),
    nativeToolResultTimeoutMs: boundedNumber(
      config.get('nativeToolResultTimeoutMs', DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS),
      DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
      5_000,
      1_800_000,
    ),
    sdkIdleTimeoutMs: boundedNumber(
      config.get('sdkIdleTimeoutMs', DEFAULT_SDK_IDLE_TIMEOUT_MS),
      DEFAULT_SDK_IDLE_TIMEOUT_MS,
      30_000,
      1_800_000,
    ),
    debugLogging: booleanValue(config.get('debugLogging', true), true),
    maxNativeTools: boundedNumber(
      config.get('maxNativeTools', DEFAULT_MAX_NATIVE_TOOLS),
      DEFAULT_MAX_NATIVE_TOOLS,
      8,
      128,
    ),
    maxInlineReferenceChars: boundedNumber(
      config.get('maxInlineReferenceChars', DEFAULT_MAX_INLINE_REFERENCE_CHARS),
      DEFAULT_MAX_INLINE_REFERENCE_CHARS,
      0,
      100_000,
    ),
  };
}
