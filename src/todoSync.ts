import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';

export interface TodoItem {
  readonly id: number;
  readonly title: string;
  readonly status: 'not-started' | 'in-progress' | 'completed';
}

type TodoList = readonly TodoItem[];
type SyncPhase = 'restore' | 'finish';
const SYNC_PREFIX = 'qoder-todo-sync-';
const MAX_TODO_PROMPT_CHARS = 12_000;
const MAX_HOST_TODO_CONTEXT_CHARS = 32_000;
const MAX_HOST_TODO_BODY_CHARS = 20_000;
const SYNC_CALL_ID_PATTERN =
  /^qoder-todo-sync-(restore|finish)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:__vscode-\d+)?$/i;

function readTodoList(input: unknown): TodoList | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const list = (input as { todoList?: unknown }).todoList;
  if (!Array.isArray(list) || list.length > 100) return undefined;
  const ids = new Set<number>();
  const todos: TodoItem[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const candidate = item as { id?: unknown; title?: unknown; status?: unknown };
    if (!Number.isSafeInteger(candidate.id) || (candidate.id as number) < 1 ||
        ids.has(candidate.id as number)) return undefined;
    if (typeof candidate.title !== 'string' || !candidate.title.trim() ||
        candidate.title.length > 1_000 || /[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(candidate.title)) {
      return undefined;
    }
    if (candidate.status !== 'not-started' &&
        candidate.status !== 'in-progress' &&
        candidate.status !== 'completed') return undefined;
    ids.add(candidate.id as number);
    todos.push({
      id: candidate.id as number,
      title: candidate.title,
      status: candidate.status,
    });
  }
  return todos;
}

function writeSucceeded(result: vscode.LanguageModelToolResultPart): boolean {
  if (!Array.isArray(result.content)) return false;
  if (result.content.some((part) => part && typeof part === 'object' &&
      ((part as { isError?: boolean }).isError || (part as { is_error?: boolean }).is_error))) return false;
  return result.content.some((part) => part instanceof vscode.LanguageModelTextPart &&
    /^\s*Successfully wrote todo list(?:\s|$)/.test(part.value));
}

function syncPhase(callId: string): SyncPhase | undefined {
  if (typeof callId !== 'string') return undefined;
  const match = callId.match(SYNC_CALL_ID_PATTERN);
  return match?.[1] as SyncPhase | undefined;
}

function hostTodos(text: string): TodoList | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  const contextStart = text.indexOf('<context>');
  if (contextStart < 0) return undefined;
  const contextEnd = text.indexOf('</context>', contextStart + '<context>'.length);
  if (contextEnd < 0) return undefined;
  const requestStart = text.indexOf('<userRequest>', contextEnd + '</context>'.length);
  if (requestStart < 0) return undefined;
  if (contextEnd - contextStart > MAX_HOST_TODO_CONTEXT_CHARS) return undefined;
  const context = text.slice(contextStart, contextEnd);
  const match = context.match(/<todoList>([\s\S]*?)<\/todoList>/);
  if (!match || match[1].length > MAX_HOST_TODO_BODY_CHARS) return undefined;
  const rows: Array<{ mark: string; title: string }> = [];
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const row = line.match(/^\s*-\s*\[([xX\- ])\]\s+(.+)$/);
    if (!row) return undefined;
    const title = row[2].trim();
    if (!title || title.length > 1_000) return undefined;
    rows.push({ mark: row[1], title });
    if (rows.length > 100) return undefined;
  }
  if (rows.length === 0) return undefined;
  return rows.map((row, index) => ({
    id: index + 1,
    title: row.title,
    status: row.mark === 'x' || row.mark === 'X'
      ? 'completed'
      : row.mark === '-'
        ? 'in-progress'
        : 'not-started',
  }));
}

function sameTodos(left: TodoList, right: TodoList): boolean {
  return left.length === right.length && left.every((todo, index) =>
    todo.title === right[index].title && todo.status === right[index].status);
}

export function inspectTodoState(messages: readonly vscode.LanguageModelChatRequestMessage[]) {
  const pending = new Map<string, { todos: TodoList; index: number }>();
  const snapshots: TodoList[] = [];
  let latest: { todos: TodoList; index: number } | undefined;
  let userIndex = -1;
  let userText = '';
  for (const [index, message] of messages.entries()) {
    const hasToolResultPart = message.content.some(
      (part) => part instanceof vscode.LanguageModelToolResultPart,
    );
    if (message.role === vscode.LanguageModelChatMessageRole.User &&
        !hasToolResultPart &&
        message.content.some((part) => !(part instanceof vscode.LanguageModelToolResultPart))) {
      userIndex = index;
      userText = message.content.filter((part) => part instanceof vscode.LanguageModelTextPart)
        .map((part) => (part as vscode.LanguageModelTextPart).value).join('\n');
    }
    for (const part of message.content) {
      if (message.role === vscode.LanguageModelChatMessageRole.Assistant &&
          part instanceof vscode.LanguageModelToolCallPart && part.name === 'manage_todo_list' &&
          !part.callId.startsWith(SYNC_PREFIX)) {
        const todos = readTodoList(part.input);
        if (todos) pending.set(part.callId, { todos, index });
      }
      if (message.role === vscode.LanguageModelChatMessageRole.User && part instanceof vscode.LanguageModelToolResultPart) {
        const candidate = pending.get(part.callId);
        if (candidate && writeSucceeded(part)) {
          latest = candidate;
          snapshots.push(candidate.todos);
        }
        pending.delete(part.callId);
      }
    }
  }
  const host = hostTodos(userText);
  const writtenThisTurn = latest && latest.index > userIndex ? latest.todos : undefined;
  // An unknown host plan or an absent list may be a user clear/reset. Only
  // repair a regression to a snapshot actually acknowledged in this history.
  const restore = host && latest && !sameTodos(host, latest.todos) &&
    snapshots.some((snapshot) => sameTodos(host, snapshot)) ? latest.todos : undefined;
  return {
    confirmed: latest?.todos,
    writtenThisTurn,
    restore,
    context: restore ?? writtenThisTurn ?? host,
  };
}

export function todoPromptContext(messages: readonly vscode.LanguageModelChatRequestMessage[]): string {
  const todos = inspectTodoState(messages).context;
  if (!todos?.length) return '';
  const marks = { completed: 'x', 'in-progress': '-', 'not-started': ' ' };
  const lines = ['[Task state]'];
  let length = lines[0].length;
  let omitted = 0;
  for (const todo of todos) {
    const line = `- [${marks[todo.status]}] ${todo.title}`;
    if (length + 1 + line.length > MAX_TODO_PROMPT_CHARS) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    length += 1 + line.length;
  }
  if (lines.length === 1) return '';
  if (omitted > 0) {
    const marker = `… (${omitted} more tasks omitted)`;
    if (length + 1 + marker.length <= MAX_TODO_PROMPT_CHARS) {
      lines.push(marker);
    }
  }
  return lines.join('\n');
}

export function createTodoSyncCall(todos: TodoList, phase: SyncPhase): vscode.LanguageModelToolCallPart {
  return new vscode.LanguageModelToolCallPart(
    `${SYNC_PREFIX}${phase}-${randomUUID()}`, 'manage_todo_list',
    { todoList: todos.map((todo) => ({ ...todo })) },
  );
}

export function todoSyncResult(messages: readonly vscode.LanguageModelChatRequestMessage[]) {
  const last = messages.at(-1);
  if (last?.role !== vscode.LanguageModelChatMessageRole.User) return undefined;
  const calls = new Set<string>();
  for (const message of messages.slice(0, -1)) {
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelToolCallPart &&
          part.name === 'manage_todo_list' &&
          readTodoList(part.input) !== undefined) {
        calls.add(part.callId);
      }
    }
  }
  for (let index = last.content.length - 1; index >= 0; index -= 1) {
    const part = last.content[index];
    if (!(part instanceof vscode.LanguageModelToolResultPart)) continue;
    const phase = syncPhase(part.callId);
    if (!phase || !calls.has(part.callId)) continue;
    return { phase, success: writeSucceeded(part) };
  }
  return undefined;
}

export function withoutTodoSync(messages: readonly vscode.LanguageModelChatRequestMessage[]) {
  return messages.flatMap((message) => {
    const content = message.content.filter((part) =>
      !((part instanceof vscode.LanguageModelToolCallPart || part instanceof vscode.LanguageModelToolResultPart) &&
        syncPhase(part.callId)));
    if (content.length === message.content.length) return [message];
    if (content.length === 0) return [];
    return [{
      ...message,
      role: message.role,
      ...(message.name !== undefined ? { name: message.name } : {}),
      content,
    } as vscode.LanguageModelChatRequestMessage];
  });
}
