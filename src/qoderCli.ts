import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';

export interface CliCapabilities {
  readonly inputFormat: boolean;
  readonly outputFormat: boolean;
  readonly includePartialMessages: boolean;
  readonly thinking: boolean;
  readonly thinkingBudget: boolean;
  readonly reasoningEffort: boolean;
  readonly contextWindow: boolean;
  readonly noSessionPersistence: boolean;
  readonly tools: boolean;
  readonly strictMcpConfig: boolean;
  readonly mcpConfig: boolean;
  readonly allowedMcpServerNames: boolean;
  readonly settingSources: boolean;
  readonly settings: boolean;
  readonly disallowedTools: boolean;
}

export const DEFAULT_CLI_CAPABILITIES: CliCapabilities = {
  inputFormat: true,
  outputFormat: true,
  includePartialMessages: true,
  thinking: true,
  thinkingBudget: true,
  reasoningEffort: true,
  contextWindow: true,
  noSessionPersistence: true,
  tools: true,
  strictMcpConfig: true,
  mcpConfig: true,
  allowedMcpServerNames: true,
  settingSources: true,
  settings: true,
  disallowedTools: true,
};

export interface CliProbeInfo {
  readonly cliPath: string;
  readonly version: string;
  readonly capabilities: CliCapabilities;
  readonly helpAvailable: boolean;
}

export interface CliStatus {
  readonly loggedIn: boolean;
  readonly version?: string;
  readonly authSource?: string;
  readonly accountType?: string;
  readonly loginMethod?: string;
  readonly username?: string;
  readonly email?: string;
  readonly userType?: string;
}

export interface CliCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface CliSdkRequestOptions {
  readonly force?: boolean;
  readonly authKey?: string;
  readonly authToken?: string;
}

export interface QoderCliClientOptions {
  readonly configuredPath?: () => string | undefined;
  readonly env?: () => NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

interface CacheEntry<T> {
  readonly key: string;
  readonly value: T;
  readonly expiresAt: number;
}

const PROBE_TTL_MS = 5 * 60 * 1000;
const STATUS_TTL_MS = 30 * 1000;
const MODELS_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 20 * 1000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function expandHome(input: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(home, input.slice(2));
  }
  return input;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stats = statSync(candidate);
    if (!stats.isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathCandidates(name: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform === 'win32') {
    const extensions = (env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .filter(Boolean)
      .map((ext) => ext.toLowerCase());
    if (extensions.some((ext) => name.toLowerCase().endsWith(ext))) return [name];
    return [name, ...extensions.map((ext) => `${name}${ext}`)];
  }
  return [name];
}

export function resolveQoderCliPath(
  configuredPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = configuredPath?.trim();
  if (configured) {
    const expanded = expandHome(configured, env);
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(expanded);
    if (!isExecutableFile(resolved)) {
      throw new Error(
        `Configured qoderBridge.cliPath is not an executable file: ${configured}. `
        + 'Set qoderBridge.cliPath to the qodercli executable, or clear it to search PATH.',
      );
    }
    return resolved;
  }

  const envPath = env.QODER_CLI_PATH?.trim();
  if (envPath) {
    const expanded = expandHome(envPath, env);
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(expanded);
    if (isExecutableFile(resolved)) return resolved;
    throw new Error(
      `QODER_CLI_PATH is not an executable file: ${envPath}. `
      + 'Fix QODER_CLI_PATH or unset it and ensure qodercli is on PATH.',
    );
  }

  const pathValue = env.PATH ?? env.Path ?? '';
  const directories = pathValue.split(path.delimiter).filter(Boolean);
  for (const directory of directories) {
    for (const candidateName of pathCandidates('qodercli', env)) {
      const candidate = path.join(directory, candidateName);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  throw new Error(
    'qodercli was not found. Install the Qoder CLI and sign in (or provide QODER_PERSONAL_ACCESS_TOKEN), '
    + 'ensure "qodercli" is on PATH, or set qoderBridge.cliPath to the executable path.',
  );
}

export function authCacheKey(token?: string): string {
  const value = token?.trim();
  if (!value) return 'local';
  return `pat:${createHash('sha256').update(value).digest('hex')}`;
}

export function parseCliStatusOutput(output: string): CliStatus {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error('qodercli status did not return valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('qodercli status returned an unexpected payload.');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.logged_in !== 'boolean') throw new Error('qodercli status did not return a login state.');
  const optionalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  return {
    loggedIn: record.logged_in,
    version: optionalString(record.version),
    authSource: optionalString(record.auth_source),
    accountType: optionalString(record.account_type),
    loginMethod: optionalString(record.login_method),
    username: optionalString(record.username),
    email: optionalString(record.email),
    userType: optionalString(record.user_type),
  };
}

export function parseModelListOutput(output: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toUpperCase() === 'MODEL') continue;
    if (/^error\b/i.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    models.push(line);
  }
  return models;
}

export function parseCliCapabilities(helpText: string): CliCapabilities {
  if (!helpText.trim()) return DEFAULT_CLI_CAPABILITIES;
  const has = (flag: string): boolean => helpText.includes(flag);
  return {
    inputFormat: has('--input-format'),
    outputFormat: has('--output-format'),
    includePartialMessages: has('--include-partial-messages'),
    thinking: has('--thinking'),
    thinkingBudget: has('--thinking-budget'),
    reasoningEffort: has('--reasoning-effort'),
    contextWindow: has('--context-window'),
    noSessionPersistence: has('--no-session-persistence'),
    tools: has('--tools'),
    strictMcpConfig: has('--strict-mcp-config'),
    mcpConfig: has('--mcp-config'),
    allowedMcpServerNames: has('--allowed-mcp-server-names'),
    settingSources: has('--setting-sources'),
    settings: has('--settings'),
    disallowedTools: has('--disallowed-tools'),
  };
}

function runCliCommand(
  cliPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CliCommandResult> {
  return new Promise<CliCommandResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(cliPath, [...args], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath),
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let settled = false;
    const finish = (error: Error | undefined, result?: CliCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error(`qodercli ${args.join(' ')} timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, Math.max(1000, timeoutMs));
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error('qodercli produced more output than expected.'));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) return;
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      const message = error.code === 'ENOENT'
        ? `Unable to start qodercli at ${cliPath}. Install Qoder CLI or update qoderBridge.cliPath.`
        : `Unable to run qodercli: ${error.message}`;
      finish(new Error(message));
    });
    child.once('close', (code, signal) => {
      finish(undefined, {
        stdout,
        stderr,
        exitCode: typeof code === 'number' ? code : (signal ? 1 : -1),
      });
    });
  });
}

async function probePartialMessages(cliPath: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<boolean> {
  const flag = '--include-partial-messages';
  const unknownOption = /(?:unknown|unrecognized|unsupported) (?:option|flag|argument)/i;
  try {
    const accepted = await new Promise<boolean>((resolve) => {
      execFile(cliPath, [flag, '--help'], {
        env,
        timeout: Math.max(1000, Math.min(timeoutMs, 4000)),
        killSignal: 'SIGKILL',
        windowsHide: true,
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath),
      }, (error, _stdout, stderr) => resolve(!error && !unknownOption.test(stderr))).stdin?.end();
    });
    if (!accepted) return false;

    // 1.1.109 skips option validation with --help; the first rejected flag must be the sentinel.
    const sentinel = '--bridge-probe-end';
    const result = await runCliCommand(cliPath, [flag, sentinel], env, Math.min(timeoutMs, 1500));
    return result.exitCode !== 0 && unknownOption.test(result.stderr)
      && result.stderr.includes(sentinel) && !result.stderr.includes(flag);
  } catch {
    return false;
  }
}

function sanitizeCliDetail(text: string): string {
  const line = firstOutputLine(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\b(Bearer\s+)\S+/gi, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
  return line.slice(0, 200);
}

function authEnv(env: NodeJS.ProcessEnv, authToken?: string): NodeJS.ProcessEnv {
  const token = authToken?.trim();
  if (!token) return env;
  return { ...env, QODER_PERSONAL_ACCESS_TOKEN: token };
}

function sdkErrorMessage(error: unknown, code: unknown): string {
  const codeText = typeof code === 'string' && code.trim() ? code.trim().slice(0, 60) : '';
  const messageText = typeof error === 'string' && error.trim()
    ? sanitizeCliDetail(error)
    : '';
  if (codeText && messageText) return `qodercli --sdk failed (${codeText}): ${messageText}`;
  if (codeText) return `qodercli --sdk failed (${codeText}).`;
  if (messageText) return `qodercli --sdk failed: ${messageText}`;
  return 'qodercli --sdk failed.';
}

function runSdkDaemon(
  cliPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  sdkVersion: string,
  requests: readonly Record<string, unknown>[],
  authToken?: string,
): Promise<unknown[]> {
  return new Promise<unknown[]>((resolve, reject) => {
    let child;
    try {
      child = spawn(cliPath, ['--sdk'], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath),
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const responses: unknown[] = [];
    const expectedIds = new Map<string, number>();
    let stdoutBuffer = '';
    let stdoutBytes = 0;
    let stderrText = '';
    let settled = false;
    let nextId = 0;
    let pendingId: string | undefined;
    let pendingResolve: ((value: unknown) => void) | undefined;
    let pendingReject: ((error: Error) => void) | undefined;

    const killChild = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    const finish = (error: Error | undefined, result?: unknown[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        killChild();
        reject(error);
      } else {
        resolve(result ?? responses);
      }
    };
    const timer = setTimeout(() => {
      finish(new Error(`qodercli --sdk timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, Math.max(1000, timeoutMs));
    timer.unref?.();

    child.once('error', (error: NodeJS.ErrnoException) => {
      const message = error.code === 'ENOENT'
        ? `Unable to start qodercli at ${cliPath}. Install Qoder CLI or update qoderBridge.cliPath.`
        : `Unable to run qodercli --sdk: ${sanitizeCliDetail(error.message) || 'spawn failed'}`;
      finish(new Error(message));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 64 * 1024) stderrText += chunk.toString('utf8').slice(0, 64 * 1024);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      const detail = sanitizeCliDetail(stderrText);
      const exitText = typeof code === 'number' ? String(code) : (signal || 'unknown');
      finish(new Error(`qodercli --sdk exited before completing (${exitText})${detail ? `: ${detail}` : '.'}`));
    });

    const send = (requestId: string, request: Record<string, unknown>) => {
      if (settled) return;
      try {
        child.stdin?.write(`${JSON.stringify({
          type: 'control_request',
          request_id: requestId,
          request,
        })}\n`);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const record = parsed as Record<string, unknown>;
      if (record.type !== 'control_response') return;
      const response = record.response;
      if (!response || typeof response !== 'object' || Array.isArray(response)) return;
      const responseRecord = response as Record<string, unknown>;
      const requestId = typeof responseRecord.request_id === 'string' ? responseRecord.request_id : '';
      if (!requestId || !expectedIds.has(requestId)) return;
      const rejectCurrent = pendingReject;
      const resolveCurrent = pendingResolve;
      pendingId = undefined;
      pendingResolve = undefined;
      pendingReject = undefined;
      if (responseRecord.subtype === 'success') {
        resolveCurrent?.(responseRecord.response);
      } else {
        rejectCurrent?.(new Error(sdkErrorMessage(responseRecord.error, responseRecord.code)));
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes > 16 * 1024 * 1024) {
        finish(new Error('qodercli --sdk produced more output than expected.'));
        return;
      }
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
        if (settled) return;
        newline = stdoutBuffer.indexOf('\n');
      }
    });

    const runRequest = (request: Record<string, unknown>): Promise<unknown> => new Promise<unknown>((resolveRequest, rejectRequest) => {
      nextId += 1;
      const requestId = `qoder-bridge-${nextId}`;
      expectedIds.set(requestId, nextId);
      pendingId = requestId;
      pendingResolve = resolveRequest;
      pendingReject = rejectRequest;
      send(requestId, request);
    });

    const execute = async () => {
      const auth = authToken?.trim()
        ? { type: 'accessToken', accessToken: authToken.trim() }
        : { type: 'qodercli' };
      await runRequest({
        subtype: 'daemon.initialize',
        daemon_protocol_version: 2,
        sdk_version: sdkVersion || '1.1.109',
        sdk_language: 'typescript',
        capabilities: ['multi_session_v2'],
        auth,
      });
      for (const request of requests) {
        const value = await runRequest(request);
        responses.push(value);
      }
      finish(undefined, responses.slice());
      try {
        const shutdownId = `qoder-bridge-${nextId + 1}`;
        child.stdin?.write(`${JSON.stringify({
          type: 'control_request',
          request_id: shutdownId,
          request: { subtype: 'daemon.shutdown' },
        })}\n`);
        child.stdin?.end();
      } catch { /* ignore */ }
      const killTimer = setTimeout(killChild, 400);
      killTimer.unref?.();
      child.once('close', () => clearTimeout(killTimer));
    };

    execute().catch((error) => {
      if (!settled) finish(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

export class QoderCliClient {
  private readonly configuredPath: () => string | undefined;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private probeCache?: CacheEntry<CliProbeInfo>;
  private statusCache?: CacheEntry<CliStatus>;
  private statusRequestId = 0;
  private modelCache?: CacheEntry<string[]>;
  private sdkCatalogCache?: CacheEntry<readonly unknown[]>;
  private usageCache?: CacheEntry<unknown>;

  constructor(options: QoderCliClientOptions = {}) {
    this.configuredPath = options.configuredPath ?? (() => undefined);
    this.env = options.env ?? (() => process.env);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  public resolveCliPath(): string {
    return resolveQoderCliPath(this.configuredPath(), this.env());
  }

  public async probe(options: { force?: boolean } = {}): Promise<CliProbeInfo> {
    const cliPath = this.resolveCliPath();
    const now = this.now();
    if (!options.force && this.probeCache?.key === cliPath && now < this.probeCache.expiresAt) {
      return this.probeCache.value;
    }
    const versionResult = await runCliCommand(cliPath, ['--version'], this.env(), this.timeoutMs);
    if (versionResult.exitCode !== 0 && !versionResult.stdout.trim()) {
      const detail = firstOutputLine(versionResult.stderr) || firstOutputLine(versionResult.stdout);
      throw new Error(`qodercli --version failed${detail ? `: ${detail}` : '.'}`);
    }
    const version = firstOutputLine(versionResult.stdout) || 'unknown';
    let capabilities = DEFAULT_CLI_CAPABILITIES;
    let helpAvailable = false;
    try {
      const helpResult = await runCliCommand(cliPath, ['--help'], this.env(), this.timeoutMs);
      const helpText = `${helpResult.stdout}\n${helpResult.stderr}`;
      if (helpText.trim()) {
        capabilities = parseCliCapabilities(helpText);
        helpAvailable = true;
      }
    } catch {
      capabilities = DEFAULT_CLI_CAPABILITIES;
    }
    if (!helpAvailable || !capabilities.includePartialMessages) {
      capabilities = {
        ...capabilities,
        includePartialMessages: await probePartialMessages(cliPath, this.env(), this.timeoutMs),
      };
    }
    const value: CliProbeInfo = { cliPath, version, capabilities, helpAvailable };
    this.probeCache = { key: cliPath, value, expiresAt: now + PROBE_TTL_MS };
    return value;
  }

  public async status(options: { force?: boolean; authKey?: string; authToken?: string; ignorePat?: boolean } = {}): Promise<CliStatus> {
    const cliPath = this.resolveCliPath();
    const now = this.now();
    const key = `${cliPath}\0${options.ignorePat ? 'local-only' : options.authKey ?? 'default'}`;
    if (!options.force && this.statusCache?.key === key && now < this.statusCache.expiresAt) {
      return this.statusCache.value;
    }
    const requestId = ++this.statusRequestId;
    const env = options.ignorePat ? { ...this.env() } : authEnv(this.env(), options.authToken);
    if (options.ignorePat) delete env.QODER_PERSONAL_ACCESS_TOKEN;
    const result = await runCliCommand(cliPath, ['status', '-o', 'json'], env, this.timeoutMs);
    if (result.exitCode !== 0) {
      const detail = firstOutputLine(result.stderr) || firstOutputLine(result.stdout);
      throw new Error(`qodercli status failed${detail ? `: ${detail}` : '.'}`);
    }
    const value = parseCliStatusOutput(result.stdout);
    if (requestId === this.statusRequestId) this.statusCache = { key, value, expiresAt: now + STATUS_TTL_MS };
    return value;
  }

  public async listModels(options: { force?: boolean; authKey?: string; authToken?: string } = {}): Promise<string[]> {
    const cliPath = this.resolveCliPath();
    const probe = await this.probe();
    const now = this.now();
    const key = `${probe.cliPath}\0${probe.version}\0${options.authKey ?? 'default'}`;
    if (!options.force && this.modelCache?.key === key && now < this.modelCache.expiresAt) {
      return this.modelCache.value;
    }
    const result = await runCliCommand(cliPath, ['--list-models'], authEnv(this.env(), options.authToken), this.timeoutMs);
    if (result.exitCode !== 0) {
      const detail = firstOutputLine(result.stderr) || firstOutputLine(result.stdout);
      throw new Error(`qodercli --list-models failed${detail ? `: ${detail}` : '.'}`);
    }
    const models = parseModelListOutput(result.stdout);
    if (models.length === 0) {
      throw new Error('qodercli --list-models returned no models.');
    }
    this.modelCache = { key, value: models, expiresAt: now + MODELS_TTL_MS };
    return models;
  }


  public async listModelCatalog(options: CliSdkRequestOptions = {}): Promise<readonly unknown[]> {
    const cliPath = this.resolveCliPath();
    const probe = await this.probe();
    const now = this.now();
    const authIdentity = options.authKey ?? authCacheKey(options.authToken);
    const key = `${probe.cliPath}\0${probe.version}\0${authIdentity}`;
    if (!options.force && this.sdkCatalogCache?.key === key && now < this.sdkCatalogCache.expiresAt) {
      return this.sdkCatalogCache.value;
    }
    const sdkVersion = probe.version && probe.version !== 'unknown' ? probe.version : '1.1.109';
    const responses = await runSdkDaemon(
      cliPath,
      this.env(),
      this.timeoutMs,
      sdkVersion,
      [{ subtype: 'daemon.get_models', fetchStrategy: 'live' }],
      options.authToken,
    );
    const payload = responses[0];
    const record = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : undefined;
    const models = Array.isArray(record?.models)
      ? record.models
      : (Array.isArray(payload) ? payload : undefined);
    if (!models) {
      throw new Error('qodercli --sdk get_models returned no model list.');
    }
    this.sdkCatalogCache = { key, value: models, expiresAt: now + MODELS_TTL_MS };
    return models;
  }

  public async getUsageInfo(options: CliSdkRequestOptions = {}): Promise<unknown> {
    const cliPath = this.resolveCliPath();
    const probe = await this.probe();
    const now = this.now();
    const authIdentity = options.authKey ?? authCacheKey(options.authToken);
    const key = `${probe.cliPath}\0${probe.version}\0${authIdentity}`;
    if (!options.force && this.usageCache?.key === key && now < this.usageCache.expiresAt) {
      return this.usageCache.value;
    }
    const sdkVersion = probe.version && probe.version !== 'unknown' ? probe.version : '1.1.109';
    const responses = await runSdkDaemon(
      cliPath,
      this.env(),
      this.timeoutMs,
      sdkVersion,
      [{ subtype: 'daemon.get_usage_info' }],
      options.authToken,
    );
    const value = responses[0];
    if (!value || typeof value !== 'object') {
      throw new Error('qodercli --sdk get_usage_info returned an unexpected payload.');
    }
    this.usageCache = { key, value, expiresAt: now + STATUS_TTL_MS };
    return value;
  }

  public invalidateStatus(): void {
    this.statusRequestId += 1;
    this.statusCache = undefined;
  }

  public clearCache(): void {
    this.probeCache = undefined;
    this.invalidateStatus();
    this.modelCache = undefined;
    this.sdkCatalogCache = undefined;
    this.usageCache = undefined;
  }
}

function firstOutputLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ? line.slice(0, 300) : '';
}
