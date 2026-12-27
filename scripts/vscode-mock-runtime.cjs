class LanguageModelTextPart {
  constructor(value) {
    this.value = value;
  }
}

class LanguageModelToolResultPart {
  constructor(callId, content) {
    this.callId = callId;
    this.content = content;
  }
}

class LanguageModelToolCallPart {
  constructor(callId, name, input) {
    this.callId = callId;
    this.name = name;
    this.input = input;
  }
}

class LanguageModelDataPart {
  constructor(data, mimeType) {
    this.data = data;
    this.mimeType = mimeType;
  }
}

class LanguageModelToolResult {
  constructor(content) {
    this.content = content;
  }
}

class MarkdownString {
  constructor(value = '') {
    this.value = value;
  }
}

class EventEmitter {
  constructor() {
    this.listeners = new Set();
  }

  get event() {
    return (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
  }

  fire(value) {
    for (const listener of [...this.listeners]) listener(value);
  }

  dispose() {
    this.listeners.clear();
  }
}

module.exports = {
  LanguageModelTextPart,
  LanguageModelDataPart,
  LanguageModelToolResultPart,
  LanguageModelToolCallPart,
  LanguageModelToolResult,
  MarkdownString,
  EventEmitter,
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  window: {},
  commands: {
    executeCommand() {
      return Promise.resolve();
    },
  },
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: { fsPath: process.cwd() } }],
    getConfiguration() {
      return {
        get(_key, defaultValue) {
          return defaultValue;
        },
        async update() {},
      };
    },
    onDidChangeWorkspaceFolders() {
      return { dispose() {} };
    },
  },
  lm: {
    registerTool() {
      return { dispose() {} };
    },
    registerLanguageModelChatProvider() {
      return { dispose() {} };
    },
  },
};

let LanguageModelThinkingPartCtor;
Object.defineProperty(module.exports, 'LanguageModelThinkingPart', {
  configurable: true,
  enumerable: true,
  get() { return LanguageModelThinkingPartCtor; },
  set(value) { LanguageModelThinkingPartCtor = value; },
});
