import assert from 'node:assert/strict';
import test from 'node:test';

import { selectNativeTools, selectNativeToolsWithReport } from '../out/nativeToolPolicy.js';

test('caps optional host tools while retaining core coding tools', () => {
  const optional = Array.from({ length: 60 }, (_, index) => ({
    name: `optional_${index}`,
    description: 'optional provider tool',
    inputSchema: { type: 'object' },
  }));
  const tools = [
    ...optional,
    {
      name: 'run_in_terminal',
      description: `Run a command. ${'verbose '.repeat(80)}`,
      inputSchema: { type: 'object' },
    },
    { name: 'read_file', description: 'Read a file.' },
    { name: 'run_in_terminal', description: 'duplicate' },
  ];

  const selected = selectNativeTools(tools, 8);
  const names = selected.map((tool) => tool.name);

  assert.equal(selected.length, 8);
  assert.equal(new Set(names).size, selected.length);
  assert.ok(names.includes('run_in_terminal'));
  assert.ok(names.includes('read_file'));
  assert.ok(selected.every((tool) => tool.description.length <= 4096));
});

test('keeps terminal output tools and their full operational guidance within the tool limit', () => {
  const description = `Get terminal output. ${'Only use for background commands. '.repeat(9)}Do NOT poll; end your turn and wait.`;
  const optional = Array.from({ length: 91 }, (_, index) => ({ name: `optional_${index}`, description: 'optional' }));
  const selected = selectNativeTools([
    { name: 'run_in_terminal', description: 'Run commands.' }, ...optional,
    { name: 'get_terminal_output', description },
  ], 91);
  const terminal = selected.find((tool) => tool.name === 'get_terminal_output');
  assert.ok(terminal);
  assert.match(terminal.description, /Do NOT poll; end your turn and wait/);
  assert.ok(selected.some((tool) => tool.name === 'run_in_terminal'));
});

test('keeps both terminal tools even when the configured limit is very small', () => {
  const core = ['read_file', 'grep_search', 'file_search', 'list_dir', 'get_errors',
    'manage_todo_list', 'create_file', 'replace_string_in_file'];
  const selected = selectNativeTools([
    ...core.map((name) => ({ name, description: name })),
    { name: 'run_in_terminal', description: 'Run.' },
    { name: 'get_terminal_output', description: 'Get result.' },
  ], 8);
  assert.equal(selected.length, 8);
  assert.ok(selected.some((tool) => tool.name === 'run_in_terminal'));
  assert.ok(selected.some((tool) => tool.name === 'get_terminal_output'));
});

test('keeps all 91 host tools when using the default limit', () => {
  const tools = Array.from({ length: 91 }, (_, index) => ({
    name: `host_tool_${index}`,
    description: `Host tool ${index}.`,
    inputSchema: { type: 'object' },
  }));

  const selected = selectNativeTools(tools, 91);

  assert.equal(selected.length, 91);
  assert.deepEqual(
    selected.map((tool) => tool.name),
    tools.map((tool) => tool.name),
  );
});

test('prefers the host read_file over the workspace-only fallback', () => {
  const selected = selectNativeTools([
    {
      name: 'qoder_read_file',
      description: 'Read a UTF-8 file inside the current workspace.',
      inputSchema: { type: 'object' },
    },
    {
      name: 'read_file',
      description: 'Read files and VS Code chat-session resources.',
      inputSchema: { type: 'object' },
    },
  ], 91);

  assert.deepEqual(selected.map((tool) => tool.name), ['read_file']);
});

test('keeps qoder_read_file when the host has no native read_file', () => {
  const selected = selectNativeTools([
    {
      name: 'qoder_read_file',
      description: 'Read a UTF-8 file inside the current workspace.',
      inputSchema: { type: 'object' },
    },
  ], 91);

  assert.deepEqual(selected.map((tool) => tool.name), ['qoder_read_file']);
});

function assertWellFormedUtf16(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${index}`);
      index += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), `lone low surrogate at ${index}`);
    }
  }
}

test('reports dropped tools and never drops core tools ahead of optional tools', () => {
  const optional = Array.from({ length: 5 }, (_, index) => ({
    name: `optional_${index}`,
    description: 'optional provider tool',
  }));
  const report = selectNativeToolsWithReport([
    ...optional,
    { name: 'run_in_terminal', description: 'Run a command.' },
    { name: 'read_file', description: 'Read a file.' },
    { name: 'run_in_terminal', description: 'duplicate' },
  ], 3);

  assert.equal(report.limit, 3);
  assert.equal(report.totalCount, 7);
  assert.equal(report.selected.length, 3);
  assert.equal(report.coreDropped, false);
  assert.equal(report.droppedCount, 4);
  assert.deepEqual(report.selected.map((tool) => tool.name), [
    'run_in_terminal',
    'read_file',
    'optional_0',
  ]);
  assert.deepEqual(report.droppedNames, [
    'optional_1',
    'optional_2',
    'optional_3',
    'optional_4',
  ]);
});

test('flags coreDropped when the limit is smaller than the core tool set', () => {
  const report = selectNativeToolsWithReport([
    { name: 'read_file', description: 'Read a file.' },
    { name: 'grep_search', description: 'Search files.' },
    { name: 'run_in_terminal', description: 'Run a command.' },
    { name: 'optional_0', description: 'Optional.' },
  ], 2);

  assert.equal(report.selected.length, 2);
  assert.equal(report.coreDropped, true);
  assert.equal(report.droppedCount, 2);
  assert.deepEqual(report.selected.map((tool) => tool.name), [
    'run_in_terminal',
    'read_file',
  ]);
  assert.deepEqual(report.droppedNames, ['grep_search', 'optional_0']);
});

test('truncates long descriptions without splitting UTF-16 surrogate pairs', () => {
  const longDescription = `header ${'😀'.repeat(5_000)}`;
  const [tool] = selectNativeTools([{
    name: 'emoji_tool',
    description: longDescription,
  }], 1);

  assert.ok(tool.description.length <= 4096);
  assertWellFormedUtf16(tool.description);
  assert.match(tool.description, /…/);
});
