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

function readTodoList(input: unknown): TodoList | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const list = (input as { todoList?: unknown }).todoList;
  if (!Array.isArray(list) || list.length > 100) return undefined;
  const ids = new Set<number>();
  const todos: TodoItem[] = [];
  for (const item of list) {
    if (!item || !Number.isSafeInteger(item.id) || item.id < 1 || ids.has(item.id) ||
        typeof item.title !== 'string' || !item.title.trim() || item.title.length > 1_000 || /[\r\n]/.test(item.title) ||
        !['not-started', 'in-progress', 'completed'].includes(item.status)) return undefined;
    ids.add(item.id);
    todos.push({ id: item.id, title: item.title, status: item.status });
  }
  return todos;
}

function writeSucceeded(result: vscode.LanguageModelToolResultPart): boolean {
  if (result.content.some((part) => part && typeof part === 'object' &&
      ((part as { isError?: boolean }).isError || (part as { is_error?: boolean }).is_error))) return false;
  return result.content.some((part) => part instanceof vscode.LanguageModelTextPart &&
    /^Successfully wrote todo list(?:\s|$)/.test(part.value));
}

function syncPhase(callId: string): SyncPhase | undefined {
  const match = callId.match(/^qoder-todo-sync-(restore|finish)-[0-9a-f-]{36}(?:__vscode-\d+)?$/);
  return match?.[1] as SyncPhase | undefined;
}

function hostTodos(text: string): TodoList | undefined {
  const contextStart = text.indexOf('<context>');
  const contextEnd = text.indexOf('</context>');
  const requestStart = text.indexOf('<userRequest>', contextEnd);
  if (contextStart < 0 || contextEnd < contextStart || requestStart < contextEnd) return undefined;
  const context = text.slice(contextStart, contextEnd);
  const match = context.match(/<todoList>([\s\S]*?)<\/todoList>/);
  if (!match) return undefined;
  const rows = [...match[1].matchAll(/^\s*- \[([x\- ])\] (.+)\r?$/gm)];
  if (rows.length === 0 || rows.length > 100) return undefined;
  return rows.map((row, index) => ({
    id: index + 1,
    title: row[2].trim(),
    status: row[1] === 'x' ? 'completed' : row[1] === '-' ? 'in-progress' : 'not-started',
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
    if (message.role === vscode.LanguageModelChatMessageRole.User &&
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
  const text = ['[Task state]', ...todos.map((todo) => `- [${marks[todo.status]}] ${todo.title}`)].join('\n');
  return text.length <= 12_000 ? text : '';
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
  for (const part of last.content) {
    if (!(part instanceof vscode.LanguageModelToolResultPart)) continue;
    const phase = syncPhase(part.callId);
    if (!phase) continue;
    const call = messages.slice(0, -1).flatMap((message) => message.content).find((candidate) =>
      candidate instanceof vscode.LanguageModelToolCallPart && candidate.callId === part.callId &&
      candidate.name === 'manage_todo_list' && readTodoList(candidate.input));
    if (call) return { phase, success: writeSucceeded(part) };
  }
  return undefined;
}

export function withoutTodoSync(messages: readonly vscode.LanguageModelChatRequestMessage[]) {
  return messages.flatMap((message) => {
    const content = message.content.filter((part) =>
      !((part instanceof vscode.LanguageModelToolCallPart || part instanceof vscode.LanguageModelToolResultPart) &&
        syncPhase(part.callId)));
    if (content.length === message.content.length) return [message];
    return content.length ? [{ ...message, content }] : [];
  });
}
