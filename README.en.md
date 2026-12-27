<div align="center">

<img src="media/icon.png" width="88" height="88" alt="Qoder Team Bridge" />

# Qoder Team Bridge for VS Code Chat

[简体中文](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.md) | [English](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.en.md)

**Switch models. Keep your chat window.**

Use your Qoder Team or enterprise account in VS Code’s native Copilot Chat. `qodercli` talks to the model. VS Code shows you the diff.

[![Release](https://img.shields.io/github/v/release/qianxunslimg/qoder-vscode-bridge?color=2563eb)](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)
[![CI](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml)
![VS Code >= 1.106.0](https://img.shields.io/badge/VS_Code-%3E%3D_1.106.0-007acc)
![Zero Runtime Deps](https://img.shields.io/badge/Zero-Runtime_Deps-0d9488)
[![MIT](https://img.shields.io/badge/License-MIT-10b981)](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE)

[Quick start](#quickstart) • [Screenshots](#preview) • [Highlights](#features) • [How it works](#architecture) • [Which tool?](#compare) • [Settings & FAQ](#reference)

</div>

---

<a id="quickstart"></a>
## 🚀 Three steps to your first chat

You’ll need **VS Code `>= 1.106.0`** with Copilot Chat available.

1. **Sign in once.** Install the official `qodercli` on the machine running the extension and run `qodercli login`. Already signed in? Skip ahead.
2. **Install the bridge.** Download the `.vsix` from [GitHub Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases) and run `Extensions: Install from VSIX...` in the Command Palette. You can also check the [Marketplace](https://marketplace.visualstudio.com/items?itemName=qianxunslimg.qoder-vscode-bridge) for a published build.
3. **Pick a model.** Open Chat and choose a model under **Qoder**. Select some code and give it a try:

> The comment on this branch says “should never happen.” Write a test that proves it wrong.

**Using SSH, WSL or a Dev Container?** The extension runs on the workspace host. Install `qodercli` there too. No browser on that machine? Run `Qoder: Set Personal Access Token` to supply a PAT. It replaces the login, not the CLI.

<a id="preview"></a>
## 🖥️ Two places to click

<p align="center">
  <img src="https://raw.githubusercontent.com/qianxunslimg/qoder-vscode-bridge/main/docs/images/qoder-team-chat.png" width="760" alt="Qoder in the native VS Code Chat model picker, showing Sonus Max · 1M" />
  <br/><sub><b>Chat model picker</b> · Pick Qoder models like <code>Sonus · Max · 1M</code> right inside Copilot Chat</sub>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/qianxunslimg/qoder-vscode-bridge/main/docs/images/control-center.png" width="760" alt="Qoder Control Center with local login and PAT, organization quota, four model cards and collapsed advanced settings" />
  <br/><sub><b>Qoder in the status bar</b> · Check the active account, live quota and model overrides (demo data)</sub>
</p>

<a id="features"></a>
## ✨ What comes in handy?

- 🛠️ **A one-line fix touched eight files?** Review inline diffs and approve tool calls in Chat. If the fix got a little too ambitious, roll back to a checkpoint.
- 📸 **“What about the top right of that screenshot?”** No need to paste it twice. Vision models get the current images plus up to two from your previous message (4 MiB total for those earlier images).
- 🎚️ **Give each model its own settings.** The Control Center shows what your account supports. Context and reasoning effort start at the highest available levels. Dial either down or reset just that model.
- 🧾 **What did that turn cost? What’s left for the team?** Session credits and organization quota appear separately. Usage normally refreshes every five minutes. Click the status bar to see whether local login or a PAT is in charge.

<a id="architecture"></a>
## 🧠 How it works

```mermaid
flowchart LR
    Chat["VS Code Copilot Chat"] <--> Bridge["Qoder Team Bridge"]
    Bridge <-->|stream-json| CLI["qodercli"]
    CLI <--> Cloud["Qoder Cloud"]
    CLI <-->|"Tool calls and results"| MCP["Loopback HTTP MCP"] <--> Bridge
```

Each new message starts a `qodercli` process that streams the answer back to Chat. The bridge starts an MCP server only when VS Code supplies tools. For a file read, VS Code handles approval and execution, then sends the result back to **the same CLI process**. Reading the next file doesn’t mean another startup.

**What’s the wait?** A CLI cold start costs roughly **2.5 seconds** per turn, depending on your machine. The native tool loop takes HTTP MCP results one at a time, so long chains of tools add up.

Model and quota lookups use `qodercli --sdk` with `daemon.get_models` and `daemon.get_usage_info`. No need to spend a “hello” checking your balance.

## 🔒 Security & privacy

- **Tool calls stay on loopback.** The MCP server listens on `127.0.0.1` on the extension host. The OS picks the port. Each server gets a fresh random Bearer token.
- **The model runs in the cloud.** The CLI starts in an empty temporary directory, but the prompt includes your workspace path. Chat messages, attachments and tool results sent to the model go to Qoder Cloud.
- **Saved PATs live in VS Code SecretStorage.** The panel masks email addresses. Bridge diagnostics record metadata such as events and lengths, not tokens, prompt bodies, file contents or paths.

<a id="compare"></a>
## 🧭 Which tool fits?

| If you want to… | Try… |
| :--- | :--- |
| Pick Qoder right inside Copilot Chat | **Qoder Team Bridge**. You’re here. |
| Give your agent a separate ACP panel and explore session management | Compare [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) and [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay) |
| Let Claude or Codex plan while `qodercli` edits code and runs tests | Sister project [ligong-qoder-mcp](https://github.com/qianxunslimg/ligong-qoder-mcp) puts the worker in an isolated Git worktree |

<a id="reference"></a>
## ⚙️ Settings & troubleshooting

<details>
<summary><strong>FAQ · 128 tools, missing CLI, wrong account, stale models</strong></summary>

**Where did 128 tools come from?** VS Code counts all enabled tools. The bridge registers just `qoder_read_file`, a read-only workspace text reader. Deselect unused tools or MCP servers in Chat. A warning naming `qoderBridge.maxNativeTools` means the bridge trimmed this request. Raising it won’t bypass VS Code’s limit.

**Can’t find `qodercli`?** Run `qodercli --version` and `qodercli status -o json` on the extension host. Lookup order: `qoderBridge.cliPath` → `QODER_CLI_PATH` → `PATH`. A bad explicit path stops the search. Fix it or clear it.

**Signed in as A, chatting as B?** Priority goes to the saved PAT, then `QODER_PERSONAL_ACCESS_TOKEN`, then local login. Cleared the PAT but still seeing B? Remove the environment variable from the extension host and restart it.

**Upgraded the CLI but the models look the same?** Check the CLI version in the Control Center and hover over it for the path. Run `Developer: Reload Window`, then `Qoder: Refresh Model Catalog`.

</details>

<details>
<summary><strong>Command Palette · Search for Qoder</strong></summary>

| Command | Command ID | Action |
| :--- | :--- | :--- |
| `Qoder: Open Control Center` | `qoderBridge.openControlCenter` | Check accounts, tune models and open advanced settings. |
| `Qoder: Show Usage` | `qoderBridge.showUsage` | Open the same panel to check usage. |
| `Qoder: Refresh Model Catalog` | `qoderBridge.refreshModels` | Fetch models for the active account. |
| `Qoder: Set Personal Access Token` | `qoderBridge.setPat` | Save or replace a PAT. |
| `Qoder: Clear Personal Access Token` | `qoderBridge.clearPat` | Delete the saved PAT. |

</details>

<details>
<summary><strong>All settings · qoderBridge.*</strong></summary>

| Setting | Default | Purpose and range |
| :--- | :--- | :--- |
| `qoderBridge.cliPath` | `""` | CLI executable path. If empty, check `QODER_CLI_PATH`, then `PATH`. |
| `qoderBridge.modelOverrides` | `{}` | Store `contextWindow`, `contextWindowPolicy` and `reasoningEffort` by model ID. |
| `qoderBridge.includePartialMessages` | `true` | Stream text and thinking deltas where supported. |
| `qoderBridge.nativeToolLoop` | `true` | Connect VS Code tools over loopback MCP. Turn off to withhold host tools. |
| `qoderBridge.nativeToolResultTimeoutMs` | `300000` | Wait for a host tool result, `5000`–`1800000` ms. |
| `qoderBridge.sdkIdleTimeoutMs` | `300000` | Allow `30000`–`1800000` ms without CLI progress. Paused while waiting for a host tool. |
| `qoderBridge.debugLogging` | `true` | Record diagnostic metadata in Output → Qoder Bridge. |
| `qoderBridge.maxNativeTools` | `128` | Cap tools per request at `8`–`128`, prioritizing terminal and core coding tools. |
| `qoderBridge.maxInlineReferenceChars` | `24000` | Inline up to `0`–`100000` characters from selections or pasted text. |

</details>

<details>
<summary><strong>Development & packaging · Build a universal VSIX</strong></summary>

Use Node.js 22 and npm to match CI. Tests pair a mock `qodercli` with real loopback HTTP connections.

```sh
npm ci
npm run check
npm test
npm run package
```

</details>

---

[MIT](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE) · Unofficial, community-maintained extension. Not affiliated with Qoder.
