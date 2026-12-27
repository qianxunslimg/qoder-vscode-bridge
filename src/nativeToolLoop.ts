import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import {
  accessToken,
  createSdkMcpServer,
  query,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SdkMcpToolDefinition,
} from '@qoder-ai/qoder-agent-sdk';
import { z } from 'zod';
import type { QoderPromptInput } from './messageAdapter.js';
import type { NativeToolDescriptor } from './nativeToolPolicy.js';
import { imageDataFromUnknown } from './referenceAdapter.js';
import {
  BridgeDiagnostics,
  errorMetadata,
  textLength,
} from './diagnostics.js';
import {
  DEFAULT_SDK_IDLE_TIMEOUT_MS,
  SdkProgressDeadline,
  waitForSdkMessage,
} from './sdkIdleTimeout.js';

export const QODER_READ_FILE_TOOL_NAME = 'qoder_read_file';
const QODER_MCP_SERVER_NAME = 'qoder-vscode-bridge';
const NATIVE_CALL_ID_PREFIX = 'qoder-native-';
const QODER_NATIVE_TOOL_PREFIX = 'qoder_native_';
const PROXY_CALLBACK_GRACE_MS = 500;
const MAX_DEFERRED_PROXY_REQUESTS = 128;
const MIN_SECONDS_STYLE_TIMEOUT = 600;
const MAX_SECONDS_STYLE_TIMEOUT = 1_000;

// Tools that never mutate workspace or host state. They are safe for the SDK
// to schedule concurrently and must not be advertised as destructive.
const READ_ONLY_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'qoder_read_file',
  'get_terminal_output',
  'grep',
  'grep_search',
  'search',
  'find_files',
  'list_dir',
  'list_files',
  'glob',
  'semantic_search',
  'get_errors',
  'view_file',
  'view_image',
  'file_search',
  'list_code_usages',
  'vscode_listcodeusages',
  'web_fetch',
  'web_search',
]);

export function nativeToolAnnotationsFor(toolName: string): {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
} {
  const readOnly = READ_ONLY_TOOL_NAMES.has(toolName.toLowerCase());
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly,
  };
}

type JsonObject = Record<string, unknown>;

export interface NativeToolResult {
  readonly callId: string;
  readonly text: string;
  readonly isError: boolean;
  readonly content?: NativeToolContent[];
}

type NativeToolContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string };

export interface NativeToolInvocation {
  readonly callId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export type NativeSessionBoundary =
  | { readonly kind: 'tool_call'; readonly invocation: NativeToolInvocation }
  | { readonly kind: 'done' };

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

interface ProxyRequest {
  readonly proxyName: string;
  readonly input: Record<string, unknown>;
  readonly result: Deferred<CallToolResult>;
}

interface PendingCall extends ProxyRequest {
  readonly timeout: ReturnType<typeof setTimeout>;
}

interface CallToolResult {
  readonly [key: string]: unknown;
  readonly content: NativeToolContent[];
  readonly isError?: boolean;
}

interface NativeSessionOptions {
  readonly pat: string;
  readonly cwd: string;
  readonly model: string;
  readonly extraArgs?: Readonly<Record<string, string | null>>;
  readonly maxTurns: number;
  readonly nativeToolResultTimeoutMs?: number;
  readonly sdkIdleTimeoutMs?: number;
  readonly onClosed?: (session: NativeQoderSession) => void;
  readonly onToolTimeout?: (toolName: string, timeoutMs: number) => void;
  readonly diagnostics?: BridgeDiagnostics;
  readonly recoveredToolCall?: {
    readonly invocation: NativeToolInvocation;
    readonly result: NativeToolResult;
  };
  readonly prompt: QoderPromptInput;
  readonly nativeTools: readonly NativeToolDescriptor[];
}

const NATIVE_PROMPT_INSTRUCTIONS = [
  'Tools whose names start with qoder_native_ are VS Code host proxies. Use only those proxy names when a tool is necessary; do not call or simulate Qoder built-in tools.',
  'The host, not Qoder, executes the operation and returns its result.',
  'Do not use tools for greetings, casual conversation, or questions that can be answered from the current context.',
  'When the prompt contains [Attached file reference], use its path or URI and read_file before answering if the file is relevant. When [Selected content] is present, treat it as the user-selected range and use the supplied range as a guide for any follow-up read.',
  'When [Active editor file] or [Active editor selection] is present, treat it as the current user reference and do not describe older image attachments as the current reference.',
  'For a task that needs tools, briefly state one concrete plan sentence before the first call. Do not repeat generic progress narration between calls because VS Code renders tool activity.',
  'If the host returns a tool error, correct the arguments and retry the same proxy when appropriate.',
  'Continue using tools as needed until the user request is complete; then return a concise final answer.',
].join('\n');

export function buildNativePrompt(prompt: QoderPromptInput): QoderPromptInput {
  if (typeof prompt === 'string') {
    return `${prompt}\n\n${NATIVE_PROMPT_INSTRUCTIONS}`;
  }

  return (async function* nativePrompt(): AsyncIterable<SDKUserMessage> {
    for await (const message of prompt) {
      const content = message.message.content;
      yield {
        ...message,
        message: {
          ...message.message,
          content:
            typeof content === 'string'
              ? `${content}\n\n${NATIVE_PROMPT_INSTRUCTIONS}`
              : [
                  ...content,
                  { type: 'text', text: `\n\n${NATIVE_PROMPT_INSTRUCTIONS}` },
                ],
        },
      };
    }
  })();
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  };
}

class AsyncQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<Deferred<T | undefined>> = [];
  private closed = false;
  private closeError: unknown;

  public push(value: T): boolean {
    if (this.closed) {
      return false;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(value);
      return true;
    }
    this.values.push(value);
    return true;
  }

  public end(error?: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (!waiter) {
        continue;
      }
      if (error) {
        waiter.reject(error);
      } else {
        waiter.resolve(undefined);
      }
    }
  }

  public close(error?: unknown, onQueued?: (value: T) => void): void {
    this.closeError = error;
    this.end(error);
    while (this.values.length > 0) {
      const value = this.values.shift();
      if (value !== undefined) {
        onQueued?.(value);
      }
    }
  }

  public async next(): Promise<T | undefined> {
    const value = this.values.shift();
    if (value !== undefined) {
      return value;
    }
    if (this.closed) {
      if (this.closeError) {
        throw this.closeError;
      }
      return undefined;
    }
    const waiter = deferred<T | undefined>();
    this.waiters.push(waiter);
    return waiter.promise;
  }
}

function objectValue(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null
    ? (value as JsonObject)
    : undefined;
}

function textValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function arrayValue(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function sameToolInput(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameToolInput(value, right[index]));
  }
  const leftObject = objectValue(left);
  const rightObject = objectValue(right);
  if (!leftObject || !rightObject) {
    return false;
  }
  const leftKeys = Object.keys(leftObject);
  const rightKeys = Object.keys(rightObject);
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key) =>
      Object.prototype.hasOwnProperty.call(rightObject, key) &&
      sameToolInput(leftObject[key], rightObject[key]));
}

function parsedProxyInput(
  proxy: NativeToolDescriptor,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!proxy.inputSchema) {
    return normalizeNativeToolInput(proxy.name, input);
  }
  // Use the same passthrough schema that the MCP server registers so the
  // callback input and the expected host input cannot diverge.
  const schema = nativeToolInputZodSchema(proxy.inputSchema);
  const parsed = schema.safeParse(input);
  return normalizeNativeToolInput(
    proxy.name,
    (parsed.success ? parsed.data : input) as Record<string, unknown>,
  );
}

function proxyNameFor(toolName: string, index: number): string {
  const normalized = toolName.replace(/[^A-Za-z0-9_-]+/g, '_');
  const suffix = normalized || `tool_${index}`;
  return `${QODER_NATIVE_TOOL_PREFIX}${index}_${suffix}`.slice(0, 64);
}

function jsonSchemaLiteral(value: unknown): any {
  if (value === null) {
    return z.null();
  }
  switch (typeof value) {
    case 'string':
      return z.literal(value);
    case 'number':
      return z.literal(value);
    case 'boolean':
      return z.literal(value);
    default:
      return z.unknown();
  }
}

function withJsonSchemaDescription(value: JsonObject, schema: any): any {
  const description = textValue(value.description)?.trim();
  return description ? schema.describe(description) : schema;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function applyNumberConstraints(schema: any, value: JsonObject): any {
  let result = schema;
  const minimum = finiteNumber(value.minimum);
  const maximum = finiteNumber(value.maximum);
  const exclusiveMinimum = finiteNumber(value.exclusiveMinimum);
  const exclusiveMaximum = finiteNumber(value.exclusiveMaximum);
  if (exclusiveMinimum !== undefined) {
    result = result.gt(exclusiveMinimum);
  } else if (minimum !== undefined) {
    result = result.gte(minimum);
  }
  if (exclusiveMaximum !== undefined) {
    result = result.lt(exclusiveMaximum);
  } else if (maximum !== undefined) {
    result = result.lte(maximum);
  }
  return result;
}

function jsonSchemaToZod(schema: unknown): any {
  const value = objectValue(schema);
  if (!value) {
    return z.unknown();
  }

  const finish = (base: any): any => {
    let result = base;
    if (value.nullable === true && result && typeof result.nullable === 'function') {
      result = result.nullable();
    }
    return withJsonSchemaDescription(value, result);
  };

  const enumValues = arrayValue(value.enum);
  if (enumValues && enumValues.length > 0) {
    if (enumValues.length === 1) {
      return finish(jsonSchemaLiteral(enumValues[0]));
    }
    return finish(
      z.union(enumValues.map(jsonSchemaLiteral) as [any, any, ...any[]]),
    );
  }

  if (Object.prototype.hasOwnProperty.call(value, 'const')) {
    return finish(jsonSchemaLiteral(value.const));
  }

  const alternatives = arrayValue(value.oneOf ?? value.anyOf);
  if (alternatives && alternatives.length > 0) {
    if (alternatives.length === 1) {
      return finish(jsonSchemaToZod(alternatives[0]));
    }
    return finish(
      z.union(
        alternatives.map(jsonSchemaToZod) as [any, any, ...any[]],
      ),
    );
  }

  const type = value.type;
  if (Array.isArray(type)) {
    const types = type.filter((item): item is string => typeof item === 'string');
    const nonNullTypes = types.filter((item) => item !== 'null');
    if (nonNullTypes.length === 0) {
      return finish(z.null());
    }
    let parsed: any;
    if (nonNullTypes.length === 1) {
      parsed = jsonSchemaToZod({
        ...value,
        type: nonNullTypes[0],
        nullable: false,
      });
    } else {
      parsed = z.union(
        nonNullTypes.map((item) =>
          jsonSchemaToZod({ ...value, type: item, nullable: false }),
        ) as [any, any, ...any[]],
      );
    }
    if ((types.includes('null') || value.nullable === true) &&
        parsed && typeof parsed.nullable === 'function') {
      parsed = parsed.nullable();
    }
    return withJsonSchemaDescription(value, parsed);
  }

  let parsed: any;
  switch (type) {
    case 'string': {
      let stringSchema: any = z.string();
      const minLength = finiteNumber(value.minLength);
      const maxLength = finiteNumber(value.maxLength);
      if (minLength !== undefined) {
        stringSchema = stringSchema.min(Math.max(0, Math.floor(minLength)));
      }
      if (maxLength !== undefined) {
        stringSchema = stringSchema.max(Math.max(0, Math.floor(maxLength)));
      }
      const pattern = textValue(value.pattern);
      if (pattern) {
        try {
          stringSchema = stringSchema.regex(new RegExp(pattern));
        } catch {
          // Ignore an unsupported pattern instead of losing the string schema.
        }
      }
      parsed = stringSchema;
      break;
    }
    case 'integer':
      parsed = applyNumberConstraints(z.number().int(), value);
      break;
    case 'number':
      parsed = applyNumberConstraints(z.number(), value);
      break;
    case 'boolean':
      parsed = z.boolean();
      break;
    case 'null':
      parsed = z.null();
      break;
    case 'array': {
      let arraySchema: any = z.array(jsonSchemaToZod(value.items));
      const minItems = finiteNumber(value.minItems);
      const maxItems = finiteNumber(value.maxItems);
      if (minItems !== undefined) {
        arraySchema = arraySchema.min(Math.max(0, Math.floor(minItems)));
      }
      if (maxItems !== undefined) {
        arraySchema = arraySchema.max(Math.max(0, Math.floor(maxItems)));
      }
      parsed = arraySchema;
      break;
    }
    case 'object': {
      const shape = jsonSchemaShape(value);
      const additional = value.additionalProperties;
      if (Object.keys(shape).length > 0) {
        let objectSchema: any = z.object(shape);
        if (additional === false) {
          objectSchema = objectSchema.strict();
        } else if (additional === true || additional === undefined) {
          objectSchema = objectSchema.passthrough();
        } else if (objectValue(additional) !== undefined || Array.isArray(additional)) {
          objectSchema = objectSchema.catchall(jsonSchemaToZod(additional));
        } else {
          objectSchema = objectSchema.passthrough();
        }
        parsed = objectSchema;
      } else if (additional === false) {
        parsed = z.object({}).strict();
      } else if (additional === undefined || additional === true) {
        parsed = z.record(z.string(), z.unknown());
      } else {
        parsed = z.record(z.string(), jsonSchemaToZod(additional));
      }
      break;
    }
    default:
      parsed = z.unknown();
  }
  return finish(parsed);
}

function jsonSchemaShape(schema: unknown): Record<string, any> {
  const value = objectValue(schema);
  const properties = objectValue(value?.properties);
  if (!properties) {
    return {};
  }
  const required = new Set(
    (arrayValue(value?.required) ?? []).filter(
      (item): item is string => typeof item === 'string',
    ),
  );
  const shape: Record<string, any> = {};
  for (const [name, propertySchema] of Object.entries(properties)) {
    const parsed = jsonSchemaToZod(propertySchema);
    shape[name] = required.has(name) ? parsed : parsed.optional();
  }
  return shape;
}

export function nativeToolInputShape(
  schema: object | undefined,
): Record<string, any> {
  const shape = jsonSchemaShape(schema);
  // Some private tools omit their schema. Keep their arguments as a generic
  // object rather than silently forcing Qoder to call an empty-argument tool.
  return Object.keys(shape).length > 0
    ? shape
    : { input: z.record(z.string(), z.unknown()).optional() };
}

/**
 * Builds the same passthrough object schema used for MCP validation and
 * host callback input normalization. Unknown properties are retained instead
 * of being silently stripped.
 */
export function nativeToolInputZodSchema(schema: object | undefined): any {
  const value = objectValue(schema);
  if (
    value &&
    (value.type === 'object' ||
      (value.type === undefined && objectValue(value.properties)))
  ) {
    return jsonSchemaToZod({ ...value, type: 'object' });
  }
  return z.object(nativeToolInputShape(schema)).passthrough();
}

/**
 * Qoder's built-in Bash timeout is expressed in milliseconds. Models can emit
 * a seconds-style value after crossing a provider boundary, but ordinary
 * millisecond delays (for example 500ms) must not be turned into 500 seconds.
 * Repair only the upper sub-second range where whole-second intent is the
 * documented contract; preserve small millisecond values as-is.
 */
export function normalizeNativeToolInput(
  name: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (name !== 'run_in_terminal' || input.mode === 'async') {
    return input;
  }
  const timeout = input.timeout;
  if (
    typeof timeout !== 'number' ||
    !Number.isFinite(timeout) ||
    timeout < MIN_SECONDS_STYLE_TIMEOUT ||
    timeout >= MAX_SECONDS_STYLE_TIMEOUT
  ) {
    return input;
  }
  return { ...input, timeout: Math.round(timeout * 1_000) };
}

function contentParts(value: unknown): JsonObject[] {
  const message = objectValue(value);
  const content = message?.content;
  if (!Array.isArray(content)) {
    return [];
  }
  return content
    .map(objectValue)
    .filter((part): part is JsonObject => part !== undefined);
}

function messageToolCalls(message: SDKMessage): NativeToolInvocation[] {
  if (message.type !== 'assistant') {
    return [];
  }

  const calls: NativeToolInvocation[] = [];
  for (const part of contentParts(message.message)) {
    if (textValue(part.type) !== 'tool_use') {
      continue;
    }
    const callId = textValue(part.id);
    const name = textValue(part.name);
    const input = objectValue(part.input);
    if (!callId || !name || !input) {
      continue;
    }
    calls.push({ callId, name, input });
  }
  return calls;
}

function textDelta(message: SDKMessage): string | undefined {
  if (message.type !== 'stream_event') {
    return undefined;
  }
  const event = objectValue(message.event);
  const delta = objectValue(event?.delta);
  if (textValue(delta?.type) !== 'text_delta') {
    return undefined;
  }
  return textValue(delta?.text);
}

function resultError(message: SDKMessage): string {
  if (message.type !== 'result' || message.subtype === 'success') {
    return '';
  }
  return message.errors.join('\n') || 'Qoder returned an execution error.';
}

function cancellationReasonCode(reason: string): string {
  if (/timeout|timed out/i.test(reason)) {
    return 'timeout';
  }
  if (/disposed/i.test(reason)) {
    return 'disposed';
  }
  if (/cancel/i.test(reason)) {
    return 'cancelled';
  }
  return 'error';
}

function resultContent(message: vscode.LanguageModelToolResultPart): NativeToolContent[] {
  return message.content.map((item): NativeToolContent => {
    const image = imageDataFromUnknown(item);
    if (image) {
      return {
        type: 'image',
        mimeType: image.mimeType,
        data: typeof image.data === 'string'
          ? image.data
          : Buffer.from(image.data).toString('base64'),
      };
    }
    if (item instanceof vscode.LanguageModelTextPart) {
      return { type: 'text', text: item.value };
    }
    const object = objectValue(item);
    if (typeof object?.text === 'string') {
      return { type: 'text', text: object.text };
    }
    try {
      return { type: 'text', text: JSON.stringify(item) ?? '' };
    } catch {
      return { type: 'text', text: String(item) };
    }
  });
}

function resultIsError(message: vscode.LanguageModelToolResultPart): boolean {
  return message.content.some((item) => {
    const object = objectValue(item);
    return object?.isError === true || object?.is_error === true;
  });
}

function nativeToolResultFromPart(
  part: vscode.LanguageModelToolResultPart,
): NativeToolResult {
  const content = resultContent(part);
  return {
    callId: part.callId,
    text: content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join(''),
    isError: resultIsError(part),
    ...(content.some((item) => item.type === 'image') ? { content } : {}),
  };
}

/**
 * Returns every native Qoder tool result contained in the newest message.
 * VS Code delivers parallel tool results together in one message, so callers
 * that continue a live session must resolve all of them instead of dropping
 * earlier results.
 */
export function latestNativeToolResults(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): NativeToolResult[] {
  // A tool result is only a continuation boundary when it is the newest
  // message. Looking through the whole transcript would mistake an old,
  // already-completed Qoder tool call for the current user turn.
  const message = messages.at(-1);
  if (!message) {
    return [];
  }
  const seen = new Set<string>();
  const reversed: NativeToolResult[] = [];
  for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex -= 1) {
    const part = message.content[partIndex];
    if (!(part instanceof vscode.LanguageModelToolResultPart)) {
      continue;
    }
    if (!part.callId.startsWith(NATIVE_CALL_ID_PREFIX)) {
      continue;
    }
    if (seen.has(part.callId)) {
      continue;
    }
    seen.add(part.callId);
    reversed.push(nativeToolResultFromPart(part));
  }
  return reversed.reverse();
}

export function latestNativeToolResult(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): NativeToolResult | undefined {
  return latestNativeToolResults(messages).at(-1);
}

export function recoveredNativeToolCall(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  result: NativeToolResult | undefined,
): NativeSessionOptions['recoveredToolCall'] {
  if (!result) return undefined;
  for (let index = messages.length - 2; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== vscode.LanguageModelChatMessageRole.Assistant) continue;
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelToolCallPart && part.callId === result.callId) {
        const input = objectValue(part.input);
        return input ? { invocation: { callId: part.callId, name: part.name, input }, result } : undefined;
      }
    }
  }
  return undefined;
}

interface TerminalCompletionNotification {
  readonly terminalId: string;
  readonly output: string;
}

function latestTerminalCompletionNotification(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): TerminalCompletionNotification | undefined {
  const message = messages.at(-1);
  if (!message) {
    return undefined;
  }
  for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex -= 1) {
    const part = message.content[partIndex];
    if (!(part instanceof vscode.LanguageModelTextPart)) {
      continue;
    }
    const match = part.value.match(
      /^\[Terminal ([^\]\r\n]+) notification: command completed\.[^\]]*\]\r?\nTerminal output:\r?\n([\s\S]*)$/,
    );
    if (match) {
      return { terminalId: match[1], output: match[2].trimEnd() };
    }
  }
  return undefined;
}

/**
 * VS Code can deliver terminal completion as a synthetic user message before
 * it invokes a pending get_terminal_output call. Match that notification to
 * the exact terminal and feed it into the still-live Qoder session instead of
 * treating it as a new user request.
 */
export function terminalNotificationToolResult(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  invocation: NativeToolInvocation,
): NativeToolResult | undefined {
  if (invocation.name !== 'get_terminal_output') {
    return undefined;
  }
  const terminalId = textValue(invocation.input.id);
  const notification = latestTerminalCompletionNotification(messages);
  if (!terminalId || notification?.terminalId !== terminalId) {
    return undefined;
  }
  return {
    callId: invocation.callId,
    text: notification.output || '(terminal completed with no output)',
    isError: false,
  };
}

export function isNativeToolCallId(callId: string): boolean {
  return callId.startsWith(NATIVE_CALL_ID_PREFIX);
}

/**
 * A real Agent request supplies the host tools to the provider. Proxy all of
 * them through the same native boundary; an empty tool list uses the
 * SDK's text-only path.
 */
export function hasNativeToolLoopTools(
  tools: readonly vscode.LanguageModelChatTool[] | undefined,
): boolean {
  return (tools?.length ?? 0) > 0;
}

/**
 * Runs Qoder with one MCP proxy per host tool. A proxy never executes the
 * underlying operation: it pauses until VS Code invokes the matching native
 * tool and returns its result. This keeps the Qoder agent loop alive without
 * executing any tool twice. `maxTurns` is passed to the Qoder SDK as an agent
 * turn limit only: one turn may legitimately request multiple host tools, so
 * applying the same value as a per-tool limit would terminate valid sessions.
 */
export class NativeQoderSession {
  private readonly nativeSessionId = randomUUID();
  private readonly q: Query;
  private readonly messages = new AsyncQueue<SDKMessage>();
  private readonly proxyRequests = new Map<string, AsyncQueue<ProxyRequest>>();
  private unmatchedProxyRequests?: Map<string, ProxyRequest[]>;
  private consumedRecoveredCallIds?: Set<string>;
  private readonly proxyTools = new Map<
    string,
    NativeToolDescriptor & { readonly proxyName: string }
  >();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly seenToolCalls = new Set<string>();
  private readonly queuedToolCalls: NativeToolInvocation[] = [];
  private readonly abortController = new AbortController();
  private readonly pumpPromise: Promise<void>;
  private readonly onClosed?: (session: NativeQoderSession) => void;
  private readonly onToolTimeout?: (toolName: string, timeoutMs: number) => void;
  private readonly diagnostics?: BridgeDiagnostics;
  private recoveredToolCall?: NativeSessionOptions['recoveredToolCall'];
  private closed = false;
  private readonly nativeToolResultTimeoutMs: number;
  private readonly sdkIdleTimeoutMs: number;

  public get sessionId(): string {
    return this.nativeSessionId;
  }

  public constructor(options: NativeSessionOptions) {
    const configuredTimeout = options.nativeToolResultTimeoutMs;
    this.nativeToolResultTimeoutMs =
      typeof configuredTimeout === 'number' &&
      Number.isFinite(configuredTimeout) &&
      configuredTimeout > 0
        ? configuredTimeout
        : 300_000;
    const configuredIdleTimeout = options.sdkIdleTimeoutMs;
    this.sdkIdleTimeoutMs =
      typeof configuredIdleTimeout === 'number' &&
      Number.isFinite(configuredIdleTimeout) &&
      configuredIdleTimeout > 0
        ? configuredIdleTimeout
        : DEFAULT_SDK_IDLE_TIMEOUT_MS;
    this.onClosed = options.onClosed;
    this.onToolTimeout = options.onToolTimeout;
    this.diagnostics = options.diagnostics;
    this.recoveredToolCall = options.recoveredToolCall;
    const proxyTools = options.nativeTools.map((descriptor, index) => ({
      ...descriptor,
      proxyName: proxyNameFor(descriptor.name, index),
    }));
    for (const descriptor of proxyTools) {
      this.proxyTools.set(descriptor.proxyName, descriptor);
      this.proxyRequests.set(descriptor.proxyName, new AsyncQueue<ProxyRequest>());
    }

    const server = createSdkMcpServer({
      name: QODER_MCP_SERVER_NAME,
      // The SDK's tool() helper only accepts a Zod raw shape, but MCP input
      // validation needs the full object schema built below to preserve
      // passthrough/strict semantics from the host schema. Register definitions
      // directly instead of casting a ZodObject into the raw-shape slot.
      tools: proxyTools.map((descriptor): SdkMcpToolDefinition<any> => ({
        name: descriptor.proxyName,
        description: [
          `Proxy for the VS Code host tool ${descriptor.name}.`,
          descriptor.description,
          descriptor.name === 'run_in_terminal'
            ? 'Its timeout field is milliseconds: use at least 10000 for short commands and 120000 or more for builds and tests.'
            : '',
          'Return the host result to Qoder without executing the operation inside Qoder.',
        ].filter(Boolean).join(' '),
        inputSchema: nativeToolInputZodSchema(descriptor.inputSchema),
        exposedName: descriptor.proxyName,
        alwaysLoad: true,
        permissionPolicy: 'always_allow',
        annotations: nativeToolAnnotationsFor(descriptor.name),
        handler: async (input) => {
          const queue = this.proxyRequests.get(descriptor.proxyName);
          if (!queue) {
            throw new Error(`Missing proxy queue for ${descriptor.proxyName}.`);
          }
          const result = deferred<CallToolResult>();
          // The Qoder SDK normally awaits this promise, but a cancelled
          // query may abandon the MCP invocation before observing a
          // rejection. Keep the rejection handled at the bridge boundary
          // while preserving it for the SDK consumer.
          void result.promise.catch(() => undefined);
          const request = {
            proxyName: descriptor.proxyName,
            input: normalizeNativeToolInput(
              descriptor.name,
              input as Record<string, unknown>,
            ),
            result,
          };
          if (!queue.push(request)) {
            result.reject(new Error('Qoder native tool session is closed.'));
          }
          this.log('proxy_queued', {
            proxy: descriptor.proxyName,
            tool: descriptor.name,
            status: 'queued',
            inputKeyCount: Object.keys(request.input).length,
          });
          return request.result.promise;
        },
      })),
    });

    this.q = query({
      prompt: buildNativePrompt(options.prompt),
      options: {
        auth: accessToken(options.pat),
        cwd: options.cwd,
        model: options.model,
        extraArgs: options.extraArgs ? { ...options.extraArgs } : undefined,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: options.maxTurns,
        includePartialMessages: true,
        tools: proxyTools.map((descriptor) => descriptor.proxyName),
        mcpServers: { [QODER_MCP_SERVER_NAME]: server },
        // Only the MCP server created for this request may supply tools.
        // Workspace/user Qoder MCP settings must not bypass Chat approval.
        settingSources: [],
        strictMcpConfig: true,
        allowedMcpServerNames: [QODER_MCP_SERVER_NAME],
        abortController: this.abortController,
      },
    });
    this.pumpPromise = this.pump();
    this.log('session_created', {
      status: 'created',
      model: options.model,
      toolCount: proxyTools.length,
      timeoutMs: this.nativeToolResultTimeoutMs,
      sdkIdleTimeoutMs: this.sdkIdleTimeoutMs,
    });
  }

  public async start(
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  ): Promise<NativeSessionBoundary> {
    return this.consumeUntilBoundary(progress);
  }

  public async continueWithToolResult(
    result: NativeToolResult,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  ): Promise<NativeSessionBoundary> {
    return this.continueWithToolResults([result], progress);
  }

  public async continueWithToolResults(
    results: readonly NativeToolResult[],
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  ): Promise<NativeSessionBoundary> {
    if (results.length === 0) {
      throw new Error('Qoder native tool session requires at least one tool result.');
    }
    const pendingEntries: Array<{ result: NativeToolResult; pending: PendingCall }> = [];
    for (const result of results) {
      this.log('session_continue', {
        callId: result.callId,
        status: result.isError ? 'tool_error' : 'result_received',
        textLength: textLength(result.text),
        isError: result.isError,
      });
      const pending = this.pendingCalls.get(result.callId);
      if (!pending) {
        throw new Error(`Qoder native tool session has no pending call ${result.callId}.`);
      }
      pendingEntries.push({ result, pending });
    }
    let reportedError = false;
    for (const { result, pending } of pendingEntries) {
      this.clearPendingCall(result.callId);
      if (result.isError && !reportedError) {
        reportedError = true;
        progress.report(
          new vscode.LanguageModelTextPart(
            '工具执行失败，Qoder 正在根据错误决定是否重试。\n\n',
          ),
        );
      }
      pending.result.resolve({
        content: result.content?.length
          ? result.content
          : [{ type: 'text', text: result.text || '(empty tool result)' }],
        isError: result.isError,
      });
    }
    return this.consumeUntilBoundary(progress);
  }

  public async cancel(reason = 'Qoder native tool request cancelled.'): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.log('session_cancelled', {
      status: 'cancelled',
      reasonCode: cancellationReasonCode(reason),
    });
    this.notifyClosed();
    const error = new Error(reason);
    this.rejectPendingCalls(error);
    this.messages.close(error);
    this.rejectQueuedProxyRequests(error);
    this.abortController.abort();
    this.closeSdk();
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.log('session_closed', { status: 'closed' });
    this.notifyClosed();
    const error = new Error('Qoder native tool session closed.');
    this.rejectPendingCalls(error);
    this.messages.close();
    this.rejectQueuedProxyRequests(error);
    this.abortController.abort();
    this.closeSdk();
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of this.q) {
        this.messages.push(message);
      }
      this.messages.end();
    } catch (error) {
      this.messages.end(error);
    }
  }

  private async consumeUntilBoundary(
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  ): Promise<NativeSessionBoundary> {
    let streamedText = false;
    const deadline = new SdkProgressDeadline(this.sdkIdleTimeoutMs ?? DEFAULT_SDK_IDLE_TIMEOUT_MS);
    while (true) {
      const queued = this.queuedToolCalls.shift();
      if (queued) {
        const boundary = await this.dispatchToolCall(queued);
        if (boundary) return boundary;
        continue;
      }

      const message = await this.waitForSdkMessage(deadline.remainingMs());
      if (!message) {
        throw new Error('Qoder native tool session ended before returning a result.');
      }
      deadline.observe(message);

      const delta = textDelta(message);
      if (delta) {
        streamedText = true;
        progress.report(new vscode.LanguageModelTextPart(delta));
      }

      for (const call of messageToolCalls(message)) {
        if (!this.seenToolCalls.has(call.callId)) {
          this.seenToolCalls.add(call.callId);
          this.queuedToolCalls.push(call);
        }
      }
      if (this.queuedToolCalls.length > 0) {
        continue;
      }

      if (message.type === 'result') {
        if (message.subtype !== 'success') {
          throw new Error(resultError(message));
        }
        if (!streamedText && message.result.trim()) {
          progress.report(new vscode.LanguageModelTextPart(message.result));
        }
        await this.close();
        return { kind: 'done' };
      }
    }
  }

  private async dispatchToolCall(
    qoderInvocation: NativeToolInvocation,
  ): Promise<NativeSessionBoundary | undefined> {
    const proxy = this.proxyTools.get(qoderInvocation.name);
    if (!proxy) {
      throw new Error(
        `Qoder requested unsupported native proxy ${qoderInvocation.name}.`,
      );
    }
    this.log('tool_requested', {
      callId: qoderInvocation.callId,
      proxy: proxy.proxyName,
      tool: proxy.name,
      status: 'requested',
    });
    const queue = this.proxyRequests.get(proxy.proxyName);
    if (!queue) {
      throw new Error(`Missing native proxy queue for ${proxy.proxyName}.`);
    }
    const proxyRequest = await this.waitForProxyRequest(
      queue,
      proxy.proxyName,
      parsedProxyInput(proxy, qoderInvocation.input),
      this.queuedToolCalls.some((call) => call.name === proxy.proxyName),
    );
    if (!proxyRequest) {
      throw new Error(`Qoder requested ${proxy.proxyName} without a proxy request.`);
    }
    const recovered = this.recoveredToolCall;
    if (recovered) {
      const consumed = this.consumedRecoveredIds();
      const matches =
        recovered.invocation.name === proxy.name &&
        sameToolInput(
          parsedProxyInput(proxy, recovered.invocation.input),
          proxyRequest.input,
        );
      if (matches && !consumed.has(recovered.invocation.callId)) {
        consumed.add(recovered.invocation.callId);
        this.recoveredToolCall = undefined;
        const result = recovered.result;
        proxyRequest.result.resolve({
          content: [
            { type: 'text', text: '[This is the previous host result, reused after recovery. The tool was not re-executed.]' },
            ...(result.content?.length ? result.content : [{ type: 'text' as const, text: result.text || '(empty tool result)' }]),
          ],
          isError: result.isError,
        });
        this.log('recovery_result_reused', {
          callId: recovered.invocation.callId,
          tool: proxy.name,
          status: 'reused',
          isError: result.isError,
        });
        return undefined;
      }
      // Consume the one-shot recovery context on mismatch as well, but never
      // resolve an unrelated tool call with a stale result.
      this.recoveredToolCall = undefined;
      this.log('recovery_result_discarded', {
        callId: recovered.invocation.callId,
        tool: proxy.name,
        status: matches ? 'duplicate' : 'mismatch',
        isError: recovered.result.isError,
      });
    }
    const invocation = {
      name: proxy.name,
      callId: `${NATIVE_CALL_ID_PREFIX}${qoderInvocation.callId}`,
      input: proxyRequest.input,
    };
    this.pendingCalls.set(invocation.callId, {
      ...proxyRequest,
      timeout: this.startPendingCallWatchdog(invocation.callId, invocation.name),
    });
    this.log('proxy_dispatched', {
      callId: invocation.callId,
      proxy: proxy.proxyName,
      tool: proxy.name,
      status: 'dispatched',
    });
    return { kind: 'tool_call', invocation };
  }

  private deferredProxyRequests(proxyName: string): ProxyRequest[] {
    if (!this.unmatchedProxyRequests) {
      this.unmatchedProxyRequests = new Map();
    }
    let requests = this.unmatchedProxyRequests.get(proxyName);
    if (!requests) {
      requests = [];
      this.unmatchedProxyRequests.set(proxyName, requests);
    }
    return requests;
  }

  private consumedRecoveredIds(): Set<string> {
    if (!this.consumedRecoveredCallIds) {
      this.consumedRecoveredCallIds = new Set();
    }
    return this.consumedRecoveredCallIds;
  }

  private clearPendingCall(callId: string): PendingCall | undefined {
    const pending = this.pendingCalls.get(callId);
    if (!pending) {
      return undefined;
    }
    this.pendingCalls.delete(callId);
    clearTimeout(pending.timeout);
    return pending;
  }

  private rejectPendingCalls(error: Error): void {
    for (const [callId, pending] of this.pendingCalls) {
      this.pendingCalls.delete(callId);
      clearTimeout(pending.timeout);
      pending.result.reject(error);
    }
  }

  private rejectQueuedProxyRequests(error: Error): void {
    for (const queue of this.proxyRequests.values()) {
      queue.close(error, (request) => request.result.reject(error));
    }
    for (const requests of this.unmatchedProxyRequests?.values() ?? []) {
      for (const request of requests) {
        request.result.reject(error);
      }
    }
    this.unmatchedProxyRequests?.clear();
  }

  private startPendingCallWatchdog(
    callId: string,
    toolName: string,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      const pending = this.pendingCalls.get(callId);
      if (!pending || this.closed) {
        return;
      }
      this.pendingCalls.delete(callId);
      const error = this.nativeToolTimeoutError(toolName);
      this.log('tool_timeout', {
        callId,
        tool: toolName,
        status: 'timeout',
        timeoutMs: this.nativeToolResultTimeoutMs,
        ...errorMetadata(error),
      });
      try { this.onToolTimeout?.(toolName, this.nativeToolResultTimeoutMs); } catch { /* Keep cancellation reliable. */ }
      pending.result.reject(error);
      void this.cancel(error.message).catch(() => undefined);
    }, this.nativeToolResultTimeoutMs);
  }

  private async waitForProxyRequest(
    queue: AsyncQueue<ProxyRequest>,
    proxyName: string,
    expectedInput: Record<string, unknown>,
    hasOtherSameProxyCalls: boolean,
  ): Promise<ProxyRequest | undefined> {
    const takeDeferredMatch = (): ProxyRequest | undefined => {
      const unmatched = this.unmatchedProxyRequests?.get(proxyName);
      if (!unmatched?.length) {
        return undefined;
      }
      const matchedIndex = unmatched.findIndex((request) =>
        sameToolInput(request.input, expectedInput));
      return matchedIndex >= 0 ? unmatched.splice(matchedIndex, 1)[0] : undefined;
    };

    const deferredMatch = takeDeferredMatch();
    if (deferredMatch) {
      return deferredMatch;
    }

    const handshakeTimeoutMs = this.sdkIdleTimeoutMs ?? DEFAULT_SDK_IDLE_TIMEOUT_MS;
    const mismatchGraceMs = Math.max(
      1,
      Math.min(handshakeTimeoutMs, PROXY_CALLBACK_GRACE_MS),
    );
    let settled = false;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectRace!: (reason?: unknown) => void;
    const raceReject = new Promise<never>((_, reject) => {
      rejectRace = reject;
    });
    void raceReject.catch(() => undefined);

    const rejectMismatched = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      const error = new Error(
        `Qoder native proxy "${proxyName}" returned arguments that do not match the pending tool call.`,
      );
      const unmatched = this.unmatchedProxyRequests?.get(proxyName) ?? [];
      for (const request of unmatched) {
        request.result.reject(error);
      }
      unmatched.length = 0;
      rejectRace(error);
    };

    const armMismatchGrace = (): void => {
      if (graceTimer || settled) {
        return;
      }
      graceTimer = setTimeout(rejectMismatched, mismatchGraceMs);
    };

    handshakeTimer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      const seconds = Math.ceil(handshakeTimeoutMs / 1000);
      const error = new Error(
        `Qoder SDK did not dispatch native proxy "${proxyName}" within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}. ` +
        'The MCP callback may be missing; retry the request. ' +
        'Increase qoderBridge.sdkIdleTimeoutMs if needed.',
      );
      this.log('proxy_timeout', {
        proxy: proxyName,
        status: 'timeout',
        timeoutMs: handshakeTimeoutMs,
        ...errorMetadata(error),
      });
      rejectRace(error);
      void this.cancel(error.message).catch(() => undefined);
    }, handshakeTimeoutMs);

    if (
      !hasOtherSameProxyCalls &&
      (this.unmatchedProxyRequests?.get(proxyName)?.length ?? 0) > 0
    ) {
      armMismatchGrace();
    }

    try {
      const matchingRequest = (async (): Promise<ProxyRequest | undefined> => {
        while (!settled) {
          const request = await queue.next();
          if (!request || settled) {
            return undefined;
          }
          if (sameToolInput(request.input, expectedInput)) {
            return request;
          }
          // A callback can race ahead of the matching assistant tool_use event,
          // or belong to a parallel call the SDK has not surfaced yet. Defer it
          // and briefly wait for the matching callback instead of aborting.
          const deferred = this.deferredProxyRequests(proxyName);
          deferred.push(request);
          if (deferred.length >= MAX_DEFERRED_PROXY_REQUESTS) {
            rejectMismatched();
            return undefined;
          }
          this.log('proxy_input_deferred', {
            proxy: proxyName,
            status: 'deferred',
            inputKeyCount: Object.keys(request.input).length,
          });
          if (!hasOtherSameProxyCalls) {
            armMismatchGrace();
            // Let timers and other queued callbacks run when a test/source keeps
            // resolving immediately with unrelated requests.
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        return undefined;
      })();
      return await Promise.race([matchingRequest, raceReject]);
    } finally {
      settled = true;
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
    }
  }

  private async waitForSdkMessage(remainingMs: number): Promise<SDKMessage | undefined> {
    return waitForSdkMessage(
      () => this.messages.next(),
      remainingMs,
      (error) => {
        this.log('sdk_idle_timeout', {
          status: 'timeout',
          timeoutMs: this.sdkIdleTimeoutMs,
          ...errorMetadata(error),
        });
        void this.cancel(error.message).catch(() => undefined);
      },
      this.abortController?.signal,
      this.sdkIdleTimeoutMs ?? DEFAULT_SDK_IDLE_TIMEOUT_MS,
    );
  }

  private nativeToolTimeoutError(toolName: string): Error {
    const seconds = Math.ceil(this.nativeToolResultTimeoutMs / 1000);
    return new Error(
      `Qoder native tool "${toolName}" did not return a result within ${seconds} seconds. ` +
      'VS Code may have interrupted the tool call; cancel the request and retry. ' +
      'Increase qoderBridge.nativeToolResultTimeoutMs for long-running tools.',
    );
  }

  private closeSdk(): void {
    // Aborting and closing the bridge queues above is synchronous. SDK
    // interrupt/close may wait on a missing control response or a stuck MCP
    // transport; never hold the VS Code response open for that cleanup.
    try {
      void this.q.close().catch(() => undefined);
    } catch {
      // Cleanup must not replace the original result or cancellation error.
    }
    void this.pumpPromise?.catch(() => undefined);
  }

  private notifyClosed(): void {
    try {
      this.onClosed?.(this);
    } catch {
      // Session cleanup must not interrupt Qoder cancellation or close.
    }
  }

  private log(name: string, fields: Record<string, unknown> = {}): void {
    this.diagnostics?.event(name, {
      sessionId: this.sessionId,
      ...fields,
    });
  }
}
