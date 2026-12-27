import { spawn } from 'node:child_process';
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
  const optionalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  return {
    loggedIn: record.logged_in === true,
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

export class QoderCliClient {
  private readonly configuredPath: () => string | undefined;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private probeCache?: CacheEntry<CliProbeInfo>;
  private statusCache?: CacheEntry<CliStatus>;
  private modelCache?: CacheEntry<string[]>;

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
    const value: CliProbeInfo = { cliPath, version, capabilities, helpAvailable };
    this.probeCache = { key: cliPath, value, expiresAt: now + PROBE_TTL_MS };
    return value;
  }

  public async status(options: { force?: boolean; authKey?: string } = {}): Promise<CliStatus> {
    const cliPath = this.resolveCliPath();
    const now = this.now();
    const key = `${cliPath}\0${options.authKey ?? 'default'}`;
    if (!options.force && this.statusCache?.key === key && now < this.statusCache.expiresAt) {
      return this.statusCache.value;
    }
    const result = await runCliCommand(cliPath, ['status', '-o', 'json'], this.env(), this.timeoutMs);
    if (result.exitCode !== 0) {
      const detail = firstOutputLine(result.stderr) || firstOutputLine(result.stdout);
      throw new Error(`qodercli status failed${detail ? `: ${detail}` : '.'}`);
    }
    const value = parseCliStatusOutput(result.stdout);
    this.statusCache = { key, value, expiresAt: now + STATUS_TTL_MS };
    return value;
  }

  public async listModels(options: { force?: boolean; authKey?: string } = {}): Promise<string[]> {
    const cliPath = this.resolveCliPath();
    const probe = await this.probe();
    const now = this.now();
    const key = `${probe.cliPath}\0${probe.version}\0${options.authKey ?? 'default'}`;
    if (!options.force && this.modelCache?.key === key && now < this.modelCache.expiresAt) {
      return this.modelCache.value;
    }
    const result = await runCliCommand(cliPath, ['--list-models'], this.env(), this.timeoutMs);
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

  public invalidateStatus(): void {
    this.statusCache = undefined;
  }

  public clearCache(): void {
    this.probeCache = undefined;
    this.statusCache = undefined;
    this.modelCache = undefined;
  }
}

function firstOutputLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ? line.slice(0, 300) : '';
}
