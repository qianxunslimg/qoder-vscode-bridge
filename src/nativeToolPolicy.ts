export interface NativeToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: object;
}

const MAX_TOOL_DESCRIPTION_CHARS = 4096;

// Copilot orders its built-in coding tools before optional provider tools, but
// extensions can add dozens of extra entries. Keep the tools that make up a
// normal coding-agent loop even when they appear late in the host list.
const CORE_TOOL_NAMES = new Set([
  'Agent',
  'AskUserQuestion',
  'Bash',
  'Edit',
  'Glob',
  'Grep',
  'Read',
  'Write',
  'create_directory',
  'create_file',
  'file_search',
  'grep_search',
  'get_errors',
  'get_terminal_output',
  'insert_edit_into_file',
  'list_dir',
  'manage_todo_list',
  'qoder_read_file',
  'read_file',
  'replace_string_in_file',
  'run_in_terminal',
  'send_to_terminal',
  'kill_terminal',
  'runSubagent',
  'view_image',
  'vscode_askQuestions',
  'vscode_listCodeUsages',
  'vscode_renameSymbol',
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function surrogateSafeHead(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  let end = Math.min(maxChars, text.length);
  if (
    end > 0 &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return text.slice(0, end);
}

function surrogateSafeTail(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  let start = Math.max(0, text.length - maxChars);
  if (
    start > 0 &&
    start < text.length &&
    isHighSurrogate(text.charCodeAt(start - 1)) &&
    isLowSurrogate(text.charCodeAt(start))
  ) {
    start += 1;
  }
  return text.slice(start);
}

function compactDescription(name: string, description: string): string {
  const normalized = description.replace(/\s+/g, ' ').trim();
  const value = normalized || `Invoke the VS Code host tool ${name}.`;
  if (value.length <= MAX_TOOL_DESCRIPTION_CHARS) {
    return value;
  }
  const omitted = ' … ';
  const head = Math.floor((MAX_TOOL_DESCRIPTION_CHARS - omitted.length) * 0.75);
  const tail = MAX_TOOL_DESCRIPTION_CHARS - omitted.length - head;
  return (
    surrogateSafeHead(value, head).trimEnd() +
    omitted +
    surrogateSafeTail(value, tail).trimStart()
  );
}

export interface NativeToolSelectionReport {
  readonly selected: NativeToolDescriptor[];
  readonly totalCount: number;
  readonly droppedCount: number;
  readonly droppedNames: string[];
  readonly coreDropped: boolean;
  readonly limit: number;
}

/**
 * Select a bounded, deterministic tool set while retaining core coding tools.
 * Core tools are always ordered ahead of optional tools; when the limit is too
 * small to fit every core tool, the report makes that explicit instead of
 * silently dropping trailing tools.
 */
export function selectNativeToolsWithReport(
  tools: readonly NativeToolDescriptor[] | undefined,
  limit: number,
): NativeToolSelectionReport {
  const candidates = tools ?? [];
  // qoder_read_file was introduced as the first vertical-slice fallback. The
  // host read_file is strictly more capable in Agent mode because it can also
  // resolve Copilot's chat-session-resources files for large tool results.
  // Never make the model choose between two overlapping read tools.
  const hasHostReadFile = candidates.some((tool) => tool.name === 'read_file');
  const seen = new Set<string>();
  const core: NativeToolDescriptor[] = [];
  const optional: NativeToolDescriptor[] = [];

  for (const candidate of candidates) {
    if (!candidate.name || seen.has(candidate.name)) {
      continue;
    }
    if (hasHostReadFile && candidate.name === 'qoder_read_file') {
      continue;
    }
    seen.add(candidate.name);
    const descriptor = {
      name: candidate.name,
      description: compactDescription(candidate.name, candidate.description),
      inputSchema: candidate.inputSchema,
    };
    (CORE_TOOL_NAMES.has(candidate.name) ? core : optional).push(descriptor);
  }

  const boundedLimit = Number.isNaN(limit)
    ? 1
    : Number.isFinite(limit)
      ? Math.max(1, Math.floor(limit))
      : Number.MAX_SAFE_INTEGER;
  const terminal = core.filter((tool) =>
    tool.name === 'run_in_terminal' || tool.name === 'get_terminal_output');
  const otherCore = core.filter((tool) =>
    tool.name !== 'run_in_terminal' && tool.name !== 'get_terminal_output');
  // All core tools (terminal first) precede optional tools so a small limit
  // can never replace a core coding tool with an optional provider tool.
  const ordered = [...terminal, ...otherCore, ...optional];
  const selected = ordered.slice(0, boundedLimit);
  const selectedNames = new Set(selected.map((tool) => tool.name));
  const dropped = ordered.filter((tool) => !selectedNames.has(tool.name));
  return {
    selected,
    totalCount: ordered.length,
    droppedCount: dropped.length,
    droppedNames: dropped.map((tool) => tool.name),
    coreDropped: dropped.some((tool) => CORE_TOOL_NAMES.has(tool.name)),
    limit: boundedLimit,
  };
}

export function selectNativeTools(
  tools: readonly NativeToolDescriptor[] | undefined,
  limit: number,
): NativeToolDescriptor[] {
  return selectNativeToolsWithReport(tools, limit).selected;
}
