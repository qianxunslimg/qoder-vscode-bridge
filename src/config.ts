import * as vscode from 'vscode';
import { DEFAULT_MAX_INLINE_REFERENCE_CHARS } from './referenceAdapter.js';
import { DEFAULT_SDK_IDLE_TIMEOUT_MS } from './sdkIdleTimeout.js';

export { DEFAULT_SDK_IDLE_TIMEOUT_MS } from './sdkIdleTimeout.js';

export type ReasoningEffort =
  | 'auto'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'off';

export interface ModelOverride {
  readonly contextWindow?: number;
  readonly reasoningEffort?: ReasoningEffort;
}

export interface BridgeConfig {
  readonly modelOverrides: Readonly<Record<string, ModelOverride>>;
  readonly maxTurns: number;
  readonly includePartialMessages: boolean;
  readonly showActivity: boolean;
  readonly nativeToolLoop: boolean;
  readonly nativeToolResultTimeoutMs: number;
  readonly sdkIdleTimeoutMs: number;
  readonly debugLogging: boolean;
  readonly maxNativeTools: number;
  readonly maxInlineReferenceChars: number;
}

export const DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS = 5 * 60 * 1000;
export const MIN_NATIVE_TOOL_RESULT_TIMEOUT_MS = 5 * 1000;
export const MAX_NATIVE_TOOL_RESULT_TIMEOUT_MS = 30 * 60 * 1000;
export const MIN_SDK_IDLE_TIMEOUT_MS = 30 * 1000;
export const MAX_SDK_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_TURNS = 100;
export const MIN_MAX_TURNS = 1;
export const MAX_MAX_TURNS = 100;
export const MIN_MAX_NATIVE_TOOLS = 8;
export const MAX_MAX_NATIVE_TOOLS = 128;
/**
 * Current VS Code / Copilot Chat hosts expose about 91 language model tools.
 * Keeping the default at that count preserves the complete host tool set;
 * hosts with more tools are truncated safely and reported by the provider.
 */
export const DEFAULT_MAX_NATIVE_TOOLS = 91;
export const MIN_MAX_INLINE_REFERENCE_CHARS = 0;
export const MAX_MAX_INLINE_REFERENCE_CHARS = 100_000;

function clampConfigNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  const finite = typeof value === 'number' && Number.isFinite(value)
    ? value
    : fallback;
  const clamped = Math.max(min, Math.min(max, finite));
  return integer ? Math.floor(clamped) : clamped;
}

const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'off',
];

function readModelOverrides(value: unknown): Readonly<Record<string, ModelOverride>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const overrides: Record<string, ModelOverride> = {};
  for (const [modelId, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      continue;
    }
    const candidate = raw as Record<string, unknown>;
    const contextWindow = candidate.contextWindow;
    const reasoningEffort = candidate.reasoningEffort;
    const normalizedContext = typeof contextWindow === 'number' &&
      Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.floor(contextWindow)
      : undefined;
    const normalizedEffort = typeof reasoningEffort === 'string' &&
      REASONING_EFFORTS.includes(reasoningEffort as ReasoningEffort)
      ? (reasoningEffort as ReasoningEffort)
      : undefined;
    if (normalizedContext !== undefined || normalizedEffort !== undefined) {
      overrides[modelId] = {
        ...(normalizedContext !== undefined
          ? { contextWindow: normalizedContext }
          : {}),
        ...(normalizedEffort !== undefined
          ? { reasoningEffort: normalizedEffort }
          : {}),
      };
    }
  }
  return overrides;
}

export function readConfig(): BridgeConfig {
  const configuration = vscode.workspace.getConfiguration('qoderBridge');
  const modelOverrides = readModelOverrides(
    configuration.get<unknown>('modelOverrides', {}),
  );
  const maxTurns = clampConfigNumber(
    configuration.get<number>('maxTurns', DEFAULT_MAX_TURNS),
    DEFAULT_MAX_TURNS,
    MIN_MAX_TURNS,
    MAX_MAX_TURNS,
    true,
  );
  const maxNativeTools = clampConfigNumber(
    configuration.get<number>('maxNativeTools', DEFAULT_MAX_NATIVE_TOOLS),
    DEFAULT_MAX_NATIVE_TOOLS,
    MIN_MAX_NATIVE_TOOLS,
    MAX_MAX_NATIVE_TOOLS,
    true,
  );
  const nativeToolResultTimeoutMs = clampConfigNumber(
    configuration.get<number>(
      'nativeToolResultTimeoutMs',
      DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
    ),
    DEFAULT_NATIVE_TOOL_RESULT_TIMEOUT_MS,
    MIN_NATIVE_TOOL_RESULT_TIMEOUT_MS,
    MAX_NATIVE_TOOL_RESULT_TIMEOUT_MS,
  );
  const sdkIdleTimeoutMs = clampConfigNumber(
    configuration.get<number>(
      'sdkIdleTimeoutMs',
      DEFAULT_SDK_IDLE_TIMEOUT_MS,
    ),
    DEFAULT_SDK_IDLE_TIMEOUT_MS,
    MIN_SDK_IDLE_TIMEOUT_MS,
    MAX_SDK_IDLE_TIMEOUT_MS,
  );
  const maxInlineReferenceChars = clampConfigNumber(
    configuration.get<number>(
      'maxInlineReferenceChars',
      DEFAULT_MAX_INLINE_REFERENCE_CHARS,
    ),
    DEFAULT_MAX_INLINE_REFERENCE_CHARS,
    MIN_MAX_INLINE_REFERENCE_CHARS,
    MAX_MAX_INLINE_REFERENCE_CHARS,
    true,
  );

  return {
    modelOverrides,
    maxTurns,
    includePartialMessages: configuration.get<boolean>(
      'includePartialMessages',
      true,
    ),
    showActivity: configuration.get<boolean>('showActivity', true),
    nativeToolLoop: configuration.get<boolean>('nativeToolLoop', true),
    nativeToolResultTimeoutMs,
    sdkIdleTimeoutMs,
    debugLogging: configuration.get<boolean>('debugLogging', true),
    maxNativeTools,
    maxInlineReferenceChars,
  };
}
