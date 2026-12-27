import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import '../scripts/vscode-mock-require.cjs';

const require = createRequire(import.meta.url);
const vscode = require('vscode');
const { hasImageInput, messagesToPrompt } = await import('../out/messageAdapter.js');
const { imageDataFromUnknown, renderUnknownPart } = await import('../out/referenceAdapter.js');

async function collect(iterable) {
  const messages = [];
  for await (const message of iterable) {
    messages.push(message);
  }
  return messages;
}

test('rebuilds a lost tool session with its current user image and completed tool result', async () => {
  const callId = 'qoder-native-late';
  const messages = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [
      new vscode.LanguageModelTextPart('Review this screenshot and command result.'),
      new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png'),
    ] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [
      new vscode.LanguageModelToolCallPart(callId, 'run_in_terminal', { command: 'printf result' }),
    ] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [
      new vscode.LanguageModelToolResultPart(callId, [new vscode.LanguageModelTextPart('LATE_RESULT_FIXTURE')]),
    ] },
  ];

  assert.equal(hasImageInput(messages), true);
  const [message] = await collect(messagesToPrompt(messages));
  const content = message.message.content;
  const text = content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(text, /LATE_RESULT_FIXTURE/);
  assert.match(text, /run_in_terminal/);
  assert.match(text, /already attempted/i);
  assert.match(text, /check results before retrying/i);
  assert.equal(content.filter((part) => part.type === 'image').length, 1);
  assert.equal(content.find((part) => part.type === 'image').source.data, Buffer.from([1, 2, 3]).toString('base64'));
});

test('preserves images returned by the current host tool when rebuilding a session', async () => {
  const callId = 'qoder-native-image-result';
  const messages = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Inspect the tool screenshot.')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelToolCallPart(callId, 'view_image', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(callId, [
      new vscode.LanguageModelTextPart('Screenshot from tool'),
      new vscode.LanguageModelDataPart(new Uint8Array([4, 5, 6]), 'image/png'),
    ])] },
  ];
  assert.equal(hasImageInput(messages), true);
  const [message] = await collect(messagesToPrompt(messages));
  const image = message.message.content.find((part) => part.type === 'image');
  assert.equal(image.source.data, Buffer.from([4, 5, 6]).toString('base64'));
  assert.match(message.message.content.find((part) => part.type === 'text').text, /Screenshot from tool/);
});

test('does not mistake a mixed text and tool-result callback for a new user turn', async () => {
  const id = 'qoder-native-mixed';
  const messages = [
    { role: vscode.LanguageModelChatMessageRole.User, content: [
      new vscode.LanguageModelTextPart('Review the screenshot.'),
      new vscode.LanguageModelDataPart(new Uint8Array([7, 8, 9]), 'image/png'),
    ] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelToolCallPart(id, 'read_file', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [
      new vscode.LanguageModelTextPart('Host tool completed.'),
      new vscode.LanguageModelToolResultPart(id, [new vscode.LanguageModelTextPart('MIXED_CALLBACK_RESULT')]),
    ] },
  ];
  const prompt = messagesToPrompt(messages);
  assert.notEqual(typeof prompt, 'string');
  const [message] = await collect(prompt);
  assert.ok(message.message.content.some((part) => part.type === 'image'));
  assert.match(message.message.content.find((part) => part.type === 'text').text, /MIXED_CALLBACK_RESULT/);
});

test('preserves a long original request when a mixed tool callback follows it', () => {
  const id = 'qoder-native-long-request';
  const prompt = messagesToPrompt([
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart(`ORIGINAL_TASK${'x'.repeat(5_000)}ORIGINAL_END`)] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelTextPart('Working on it.'), new vscode.LanguageModelToolCallPart(id, 'read_file', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Tool completed.'), new vscode.LanguageModelToolResultPart(id, [new vscode.LanguageModelTextPart('RESULT')])] },
  ], { maxPromptChars: 1_000 });
  assert.match(prompt, /ORIGINAL_TASK/);
  assert.match(prompt, /ORIGINAL_END/);
  assert.match(prompt, /RESULT/);
});

test('does not include old tool output when the user has started a new turn', () => {
  const id = 'qoder-native-old';
  const prompt = messagesToPrompt([
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Old request')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelToolCallPart(id, 'read_file', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(id, [new vscode.LanguageModelTextPart('OLD_RESULT_FIXTURE')])] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('New request')] },
  ]);
  assert.equal(typeof prompt, 'string');
  assert.doesNotMatch(prompt, /OLD_RESULT_FIXTURE/);
  assert.match(prompt, /New request/);
});

test('bounds large recovery output and keeps its beginning and end', () => {
  const id = 'qoder-native-large';
  const prompt = messagesToPrompt([
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Summarize the command.')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelToolCallPart(id, 'run_in_terminal', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(id, [
      new vscode.LanguageModelTextPart(`RESULT_START${'x'.repeat(100_000)}RESULT_END`),
    ])] },
  ], { maxPromptChars: 3_000 });
  assert.match(prompt, /RESULT_START/);
  assert.match(prompt, /RESULT_END/);
  assert.match(prompt, /tool output omitted/i);
  assert.ok(prompt.length < 5_000);
});

test('caps recovered tool entries at 16,000 characters even with a large transcript budget', () => {
  const prompt = messagesToPrompt([
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Summarize.')] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart('large', [
      new vscode.LanguageModelTextPart(`START${'x'.repeat(100_000)}END`),
    ])] },
  ], { maxPromptChars: 750_000 });
  const recovery = prompt.slice(prompt.indexOf('[host tool]'));
  assert.equal(recovery.length, 16_000);
  assert.match(recovery, /START.*tool output omitted.*END$/s);
});

test('does not expose a large tool result when its recovery budget is zero', () => {
  const id = 'qoder-native-zero-budget';
  const prompt = messagesToPrompt([
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Summarize.')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelToolCallPart(id, 'read_file', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(id, [new vscode.LanguageModelTextPart('SHOULD_NOT_LEAK')])] },
  ], { maxPromptChars: 0 });
  assert.doesNotMatch(prompt, /SHOULD_NOT_LEAK/);
});

test('prioritizes the complete latest tool result over older outputs during recovery', () => {
  const first = 'qoder-native-first', last = 'qoder-native-last';
  const prompt = messagesToPrompt([
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('Inspect results.')] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelToolCallPart(first, 'read_file', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(first, [new vscode.LanguageModelTextPart('A'.repeat(9_000))])] },
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelToolCallPart(last, 'run_in_terminal', {})] },
    { role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelToolResultPart(last, [new vscode.LanguageModelTextPart(`LATEST_START${'B'.repeat(12_000)}LATEST_END`)])] },
  ], { maxPromptChars: 48_000 });
  assert.match(prompt, /LATEST_START/);
  assert.match(prompt, /LATEST_END/);
});

test('forwards VS Code image data as a Qoder image content block', async () => {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelTextPart('请看这张图'),
        new vscode.LanguageModelDataPart(bytes, 'image/png'),
      ],
    },
  ]);

  assert.equal(
    hasImageInput([
      {
        role: vscode.LanguageModelChatMessageRole.User,
        name: undefined,
        content: [new vscode.LanguageModelDataPart(bytes, 'image/png')],
      },
    ]),
    true,
  );
  assert.notEqual(typeof prompt, 'string');
  const [message] = await collect(prompt);
  const content = message.message.content;
  const image = content.find((part) => part.type === 'image');

  assert.ok(image);
  assert.deepEqual(image.source, {
    type: 'base64',
    media_type: 'image/png',
    data: Buffer.from(bytes).toString('base64'),
  });
  assert.match(
    content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n'),
    /请看这张图/,
  );
  assert.doesNotMatch(JSON.stringify(content), /non-text input/);
});

const user = (...content) => ({ role: vscode.LanguageModelChatMessageRole.User, content });
const png = (byte) => new vscode.LanguageModelDataPart(new Uint8Array([byte]), 'image/png');

test('replays only the preceding user image on a text follow-up, skipping mixed callbacks', async () => {
  const messages = [
    user(png(1)),
    user(new vscode.LanguageModelTextPart('Tool done'), new vscode.LanguageModelToolResultPart('old', [])),
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: [new vscode.LanguageModelTextPart('Done')] },
    user(new vscode.LanguageModelTextPart('Explain the screenshot')),
  ];
  assert.equal(hasImageInput(messages), false);
  const [message] = await collect(messagesToPrompt(messages));
  const content = message.message.content;
  assert.equal(content[1].text.trim(), '[Previous turn image 1: image/png]');
  assert.equal(content[2].source.data, 'AQ==');
  assert.doesNotMatch(content[0].text, /historical image omitted/);

  const third = messagesToPrompt([...messages, user(new vscode.LanguageModelTextPart('Next'))]);
  assert.equal(typeof third, 'string');
  assert.match(third, /\[historical image omitted\]/);
});

test('forwards current images first and limits the prior turn to two images', async () => {
  const [message] = await collect(messagesToPrompt([user(png(1), png(2), png(3)), user(png(4), png(5), png(6))]));
  const [framing, ...blocks] = message.message.content;
  assert.equal(framing.text.match(/\[historical image omitted\]/g)?.length, 1);
  assert.deepEqual(blocks.map((part) => part.type === 'text' ? part.text.trim() : part.source.data), [
    '[Attached image 1: image/png]', 'BA==',
    '[Attached image 2: image/png]', 'BQ==',
    '[Attached image 3: image/png]', 'Bg==',
    '[Previous turn image 1: image/png]', 'AQ==',
    '[Previous turn image 2: image/png]', 'Ag==',
  ]);
});

test('counts decoded bytes across previous images and skips only those that do not fit', async () => {
  const limit = 4 * 1024 * 1024;
  const large = { mimeType: 'image/jpeg', data: Buffer.alloc(limit - 1).toString('base64') };
  const [message] = await collect(messagesToPrompt([
    user(large, new vscode.LanguageModelDataPart(new Uint8Array(2), 'image/png'), png(7)),
    user(new vscode.LanguageModelTextPart('Compare')),
  ]));
  const content = message.message.content;
  assert.equal(content[0].text.match(/\[historical image omitted\]/g)?.length, 1);
  assert.equal(content.length, 5);
  assert.equal(content[1].text.trim(), '[Previous turn image 1: image/jpeg]');
  assert.equal(content[2].source.data.length, large.data.length);
  assert.equal(content[4].source.data, 'Bw==');
});

test('forwards opaque image-shaped parts instead of stringifying their bytes', async () => {
  const bytes = new Uint8Array([3, 4, 5]);
  const part = { mimeType: 'image/png', data: bytes };
  assert.equal(imageDataFromUnknown(part).mimeType, 'image/png');
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [part],
    },
  ]);

  assert.equal(hasImageInput([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [part],
    },
  ]), true);
  const [message] = await collect(prompt);
  const image = message.message.content.find((item) => item.type === 'image');
  assert.deepEqual(image.source, {
    type: 'base64',
    media_type: 'image/png',
    data: Buffer.from(bytes).toString('base64'),
  });
});

test('keeps ordinary text prompts on the existing string path', () => {
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [new vscode.LanguageModelTextPart('你好')],
    },
  ]);

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /你好/);
});

test('keeps a long current request intact when the selected model has room', () => {
  const longRequest = `FIX_THIS_FIRST\n${'x'.repeat(25_000)}MIDDLE_REFERENCE${'y'.repeat(25_000)}\nEND_REFERENCE`;
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      content: [new vscode.LanguageModelTextPart(longRequest)],
    },
  ], { maxPromptChars: 750_000 });

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /FIX_THIS_FIRST/);
  assert.match(prompt, /MIDDLE_REFERENCE/);
  assert.match(prompt, /END_REFERENCE/);
  assert.doesNotMatch(prompt, /Middle of latest message omitted/);
});

test('forwards pasted text data instead of replacing it with a MIME placeholder', () => {
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelTextPart('请评审我选中的内容：'),
        new vscode.LanguageModelDataPart(
          new TextEncoder().encode('message Foo {\n  string name = 1;\n}'),
          'text/plain',
        ),
      ],
    },
  ]);

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /\[Attached text \(text\/plain\)\]/);
  assert.match(prompt, /message Foo/);
  assert.doesNotMatch(prompt, /non-text input/);
});

test('forwards a whole-file URI reference with a path the host can read', () => {
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelDataPart(
          new TextEncoder().encode('file:///home/plusai/project/proto/demo.proto\n'),
          'text/uri-list',
        ),
      ],
    },
  ]);

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /Attached file reference/);
  assert.match(prompt, /\/home\/plusai\/project\/proto\/demo\.proto/);
  assert.match(prompt, /read_file/);
});

test('parses VS Code URI-list line fragments as selected ranges', () => {
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelDataPart(
          new TextEncoder().encode('file:///workspace/src/main.cpp#L12,3-L16,8\n'),
          'text/uri-list',
        ),
      ],
    },
  ]);

  assert.match(prompt, /Selected range: lines 12-16, columns 3-8/);
  assert.match(prompt, /\/workspace\/src\/main\.cpp/);
});

test('preserves selected text, file range, and file path from structured references', () => {
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelDataPart(
          new TextEncoder().encode(
            JSON.stringify({
              uri: 'file:///workspace/src/config.cpp',
              range: {
                start: { line: 9, character: 2 },
                end: { line: 14, character: 7 },
              },
              selectedText: 'return config.apply();',
            }),
          ),
          'application/json',
        ),
      ],
    },
  ]);

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /\/workspace\/src\/config\.cpp/);
  assert.match(prompt, /Selected range: lines 10-15, columns 2-7/);
  assert.match(prompt, /return config\.apply\(\);/);
});

test('renders unknown VS Code reference-shaped parts', () => {
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        {
          uri: { fsPath: '/workspace/include/config.hpp' },
          range: {
            start: { line: 0, character: 0 },
            end: { line: 3, character: 12 },
          },
          value: 'struct Config {};',
        },
      ],
    },
  ]);

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /\/workspace\/include\/config\.hpp/);
  assert.match(prompt, /Selected range: lines 1-4, columns 0-12/);
  assert.match(prompt, /struct Config/);
});

test('bounds large selected content while retaining a read hint', () => {
  const prompt = messagesToPrompt(
    [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        name: undefined,
        content: [
          new vscode.LanguageModelDataPart(
            new TextEncoder().encode('x'.repeat(100)),
            'text/plain',
          ),
        ],
      },
    ],
    { maxInlineChars: 16 },
  );

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /x{16}/);
  assert.match(prompt, /已省略/);
});

test('includes the active editor selection when VS Code drops reference metadata', () => {
  const prompt = messagesToPrompt(
    [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        name: undefined,
        content: [new vscode.LanguageModelTextPart('你能看到我引用的内容吗？')],
      },
    ],
    {
      activeEditorReference: {
        resource: '/workspace/.vscodeignore',
        range: 'lines 7-12',
        text: 'tsconfig.json\neslint.config.*\n*.tsbuildinfo\n*.vsix\nREADME.md\n!node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/**',
      },
    },
  );

  assert.match(prompt, /\[Active editor selection\]/);
  assert.match(prompt, /\.vscodeignore/);
  assert.match(prompt, /lines 7-12/);
  assert.match(prompt, /tsconfig\.json/);
});

test('historical references do not suppress the current editor selection', () => {
  const older = {
    role: vscode.LanguageModelChatMessageRole.User,
    content: [new vscode.LanguageModelDataPart(Buffer.from('file:///workspace/old.cpp'), 'text/uri-list')],
  };
  const current = {
    role: vscode.LanguageModelChatMessageRole.User,
    content: [new vscode.LanguageModelTextPart('看看当前选中的代码')],
  };
  const options = { activeEditorReference: {
    resource: '/workspace/current.cpp', range: 'lines 4-8', text: 'CURRENT_SELECTION',
  } };
  const prompt = messagesToPrompt([older, current], options);
  assert.match(prompt, /CURRENT_SELECTION/);
  assert.match(prompt, /\/workspace\/current\.cpp/);

  const explicit = messagesToPrompt([current, older], options);
  assert.doesNotMatch(explicit, /CURRENT_SELECTION/);
});

test('ignores thinking and reasoning parts instead of leaking them as unknown input', () => {
  class LanguageModelThinkingPart {
    constructor(value) {
      this.value = value;
    }
  }
  const prompt = messagesToPrompt([
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelTextPart('VISIBLE_ANSWER'),
        { type: 'thinking', thinking: 'SECRET_THINKING' },
        { type: 'reasoning', text: 'SECRET_REASONING' },
        new LanguageModelThinkingPart('SECRET_CLASS'),
      ],
    },
  ]);

  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /VISIBLE_ANSWER/);
  const body = prompt.slice(prompt.indexOf('[user]'));
  assert.doesNotMatch(body, /SECRET_THINKING|SECRET_REASONING|SECRET_CLASS/);
});

test('bounds rendered unknown parts by maxInlineChars without splitting surrogate pairs', () => {
  const raw = `prefix ${'😀'.repeat(2_000)}`;
  const rendered = renderUnknownPart({ type: 'unknown', payload: raw }, { maxInlineChars: 101 });
  assert.ok(rendered.length < 400);
  assert.match(rendered, /已省略/);

  const direct = renderUnknownPart(raw, { maxInlineChars: 101 });
  assert.ok(direct.length < 400);
  for (let index = 0; index < direct.length; index += 1) {
    const code = direct.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = direct.charCodeAt(index + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${index}`);
      index += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), `lone low surrogate at ${index}`);
    }
  }
});

test('handles a mixed text and tool-result message when no clean user turn exists', async () => {
  const id = 'qoder-native-mixed-only';
  const messages = [
    {
      role: vscode.LanguageModelChatMessageRole.Assistant,
      name: undefined,
      content: [new vscode.LanguageModelToolCallPart(id, 'read_file', { filePath: 'a.txt' })],
    },
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelTextPart('CALLBACK_TASK'),
        new vscode.LanguageModelDataPart(new Uint8Array([1, 2]), 'image/png'),
        new vscode.LanguageModelToolResultPart(id, [new vscode.LanguageModelTextPart('READ_RESULT')]),
      ],
    },
  ];

  const prompt = messagesToPrompt(messages);
  assert.notEqual(typeof prompt, 'string');
  const [message] = await collect(prompt);
  const content = message.message.content;
  const text = content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(text, /CALLBACK_TASK/);
  assert.match(text, /READ_RESULT/);
  assert.match(text, /read_file/);
  assert.equal(content.filter((part) => part.type === 'image').length, 1);
});
