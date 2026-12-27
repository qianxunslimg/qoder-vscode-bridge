<div align="center">

<img src="media/icon.png" width="88" height="88" alt="Qoder Team Bridge" />

# Qoder Team Bridge for VS Code Chat

**Bring your Qoder Team or business account into native VS Code Copilot Chat.** Your local `qodercli`, zero runtime npm dependencies, one **61.8 KB** universal VSIX.

[简体中文](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.md) | [English](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.en.md)

[![Release v2.0.0](https://img.shields.io/github/v/release/qianxunslimg/qoder-vscode-bridge?color=2563eb)](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)
[![VSIX 61.8 KB](https://img.shields.io/badge/VSIX-61.8_KB-0d9488)](https://github.com/qianxunslimg/qoder-vscode-bridge/releases/tag/v2.0.0)
![Zero Runtime Deps](https://img.shields.io/badge/Zero-Runtime_Deps-0d9488)
![VS Code >= 1.106.0](https://img.shields.io/badge/VS_Code-%3E%3D_1.106.0-007acc)
[![CI](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/License-MIT-10b981)](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE)

[Quick start](#quickstart) • [Features](#features) • [Architecture](#architecture) • [Which tool?](#compare) • [Settings & FAQ](#reference)

</div>

---

**Already signed in to Qoder in your terminal? Why switch chat windows to use it?**

It talks directly to your official local `qodercli` and hands tool calls back to VS Code over a zero-dependency loopback HTTP MCP server — **one 61.8 KB universal VSIX**, zero runtime npm dependencies, `npm audit` reports 0 vulnerabilities, works across Linux, macOS, and Windows, stays up to date with your CLI, and keeps the Chat UI **100% native**.

<a id="quickstart"></a>
## Three steps to your first chat

**You'll need VS Code `>= 1.106.0` with Copilot Chat available.**

1. **Sign in.** Install the official `qodercli` on the machine running the extension (`1.1.109` or newer recommended) and run `qodercli login`. Already signed in? Skip this step.
2. **Install the bridge.** Download the `.vsix` from [GitHub Releases · latest v2.0.0](https://github.com/qianxunslimg/qoder-vscode-bridge/releases/tag/v2.0.0) and run `Extensions: Install from VSIX...` in the Command Palette. Or check the version listed on the [Marketplace](https://marketplace.visualstudio.com/items?itemName=qianxunslimg.qoder-vscode-bridge).
3. **Switch models, not windows.** Open Chat and pick a model under **Qoder**. Select some code and ask: “Which branch isn't covered? Add the smallest test that hits it.”

> **SSH / WSL / Dev Containers**: The extension runs on the workspace host (`extensionKind: ["workspace"]`). Install `qodercli` there too. Can't sign in remotely? Use `Qoder: Set Personal Access Token` to supply a PAT. It replaces the login, not the CLI.

<p align="center">
  <img src="https://raw.githubusercontent.com/qianxunslimg/qoder-vscode-bridge/main/docs/images/qoder-team-chat.png" width="450" alt="Qoder models and a 1M context option in the native VS Code Chat model picker" />
  <br /><sub>Right in your usual model picker. Available models and context windows depend on your account.</sub>
</p>

<a id="features"></a>
## What makes it feel native?

- **Bad edit? Roll back to a checkpoint.** Paste screenshots, review inline diffs and toggle tools in one toolbar. Approvals and checkpoints stay in Copilot Chat.
- **Read the answer as it arrives.** Text streams live, along with thinking deltas where supported. Even if `--help` hides `--include-partial-messages`, the bridge checks the CLI parser with a sentinel flag (`--bridge-probe-end`) before enabling it.
- **“What about that screenshot?”** Vision models get the current images plus images from the immediately preceding user turn (**2 images, 4 MiB total** for that previous turn). Older images stay out.
- **Room for long conversations.** The prompt budget scales with model input capacity, from **48K–750K characters**. If a tool session expires, recovery includes up to **16K characters** of tool context without replaying completed actions.

### Click the status bar to see whose quota you're using

**`Qoder 已用 X / Y`** shows usage against the total. It refreshes every **5 minutes** and backs off automatically on failure. Click to open the Control Center Webview: cached data appears first, then background probes run with a **15-second** timeout each.

| Where to look | What you'll find |
| :--- | :--- |
| Two sign-in rows | **Local qodercli** by default, with an optional **PAT** override. The local status check ignores the PAT so you can tell the accounts apart. |
| Model cards | Live context windows (such as **1M tokens**), reasoning and vision support. Context and reasoning effort default to the highest available settings. Dial them down or reset per model. |
| Business quota bar | Organization or personal quota. If details are unavailable, the panel shows local session credits separately, never as enterprise usage. |
| Advanced settings | Collapsed until you need to change timeouts, tool limits or logging. |

<a id="architecture"></a>
## One conversation, three paths

```mermaid
flowchart LR
    Chat["VS Code Copilot Chat"] <--> Bridge["qoder-vscode-bridge (61.8 KB)"]
    Bridge <-->|"stream-json"| CLI["Official local qodercli"]
    Bridge <--> MCP["Loopback HTTP MCP (127.0.0.1:0, Bearer)"] <--> CLI
    Bridge -.-> Meta["--sdk · models and quota · zero credits"] -.-> CLI
    CLI <--> Cloud["Qoder Cloud"]
```

- **Chat**: Each new user turn starts an isolated `qodercli -p --input-format stream-json --output-format stream-json` process.
- **Tools**: MCP starts only when VS Code supplies tools. `tools/call` waits for host approval and execution, then returns the result to **the same CLI process**. No restart for each file read.
- **Lookups**: `qodercli --sdk` calls `daemon.get_models` and `daemon.get_usage_info` for the catalog and quota. No chat request, no model credits. The `--sdk` flag belongs to the CLI, not a bundled SDK.

### Security & privacy

- **Loopback only.** `127.0.0.1:0` lets the OS pick a port. Each server gets a random Bearer token checked in constant time with `crypto.timingSafeEqual`.
- **Empty directory, not offline.** The CLI starts with an empty temporary `cwd`. The prompt includes the workspace path, and chat content and attachments still go to Qoder Cloud. Cancellation sends `SIGTERM`, then `SIGKILL` if needed.
- **VS Code controls tools.** Where supported, the bridge passes `--tools "" --strict-mcp-config` and `--disallowed-tools ImageUnderstand`. Images travel as message content.
- **Secrets stay out of logs.** PATs saved by command live in VS Code SecretStorage. The panel masks email addresses. Bridge diagnostics record metadata and lengths, never secrets, prompt bodies, file contents or paths.

<a id="compare"></a>
## Which tool should I pick?

| If you want to… | Pick |
| :--- | :--- |
| Keep native Copilot Chat and just switch to a Qoder model | **[qoder-vscode-bridge](https://github.com/qianxunslimg/qoder-vscode-bridge)** |
| Work in a standalone ACP panel or prioritize persistent sessions | Compare session support in [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) and [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay) |
| Keep Antigravity / Claude / Codex as the Brain and save its quota by handing heavy jobs to `qodercli` | Sister project **[ligong-qoder-mcp](https://github.com/qianxunslimg/ligong-qoder-mcp)**: isolated Git worktrees for coding, a read-only sandbox for deep reviews |

**The cost of native Chat:** Each new user turn pays a CLI cold start (roughly **2.5 seconds**, depending on the machine). A persistent process is planned, not part of v2.0.0. The native loop takes HTTP MCP tool results one at a time, so waits add up on long serial tool chains.

> Seeing **128 tools**? That's VS Code warning about the total tool count. The bridge registers just **1 tool**: `qoder_read_file`, a read-only workspace text reader. The bridge has a separate per-request truncation warning. See the FAQ below.

---

<a id="reference"></a>
## Settings & troubleshooting

<details>
<summary><strong>All settings · qoderBridge.*</strong></summary>

| Setting | Type | Default | Purpose and range |
| :--- | :--- | :--- | :--- |
| `qoderBridge.cliPath` | `string` | `""` | CLI executable path. If empty, check `QODER_CLI_PATH`, then `PATH`. |
| `qoderBridge.modelOverrides` | `object` | `{}` | Store `contextWindow`, `contextWindowPolicy` and `reasoningEffort` by model ID. |
| `qoderBridge.includePartialMessages` | `boolean` | `true` | Stream text and thinking deltas when supported. |
| `qoderBridge.nativeToolLoop` | `boolean` | `true` | Connect VS Code tools over loopback MCP. Turn off to withhold host tools. |
| `qoderBridge.nativeToolResultTimeoutMs` | `number` | `300000` | Wait for a host tool result, `5000`–`1800000` ms. |
| `qoderBridge.sdkIdleTimeoutMs` | `number` | `300000` | Allow `30000`–`1800000` ms without meaningful CLI progress. Paused while waiting for a host tool. |
| `qoderBridge.debugLogging` | `boolean` | `true` | Record diagnostic metadata in Output → Qoder Bridge. |
| `qoderBridge.maxNativeTools` | `number` | `128` | Cap tools per request at `8`–`128`, prioritizing terminal and core coding tools. |
| `qoderBridge.maxInlineReferenceChars` | `number` | `24000` | Inline up to `0`–`100000` characters from selections or pasted text. |

</details>

<details>
<summary><strong>Command Palette & Control Center shortcuts</strong></summary>

Click **Qoder** in the status bar to open the Control Center, or search for `Qoder` in the Command Palette.

| Command Palette | Command ID | Action |
| :--- | :--- | :--- |
| `Qoder: Open Control Center` | `qoderBridge.openControlCenter` | Check accounts, tune models and open advanced settings. |
| `Qoder: Show Usage` | `qoderBridge.showUsage` | Open the same panel to check usage. |
| `Qoder: Refresh Model Catalog` | `qoderBridge.refreshModels` | Fetch models for the active account. |
| `Qoder: Set Personal Access Token` | `qoderBridge.setPat` | Store or replace a PAT. |
| `Qoder: Clear Personal Access Token` | `qoderBridge.clearPat` | Delete the saved PAT. |

</details>

<details>
<summary><strong>FAQ · Tool limits, missing CLI, wrong account, stale models</strong></summary>

**128 tools: what should I disable?** Deselect unused tools or MCP servers in the Chat toolbar. A warning naming `qoderBridge.maxNativeTools` means the bridge trimmed this request, not that VS Code hit its limit. It warns once per limit. Raising it can't bypass the host limit.

**`qodercli not found`?** Run `qodercli --version` and `qodercli status -o json` on the extension host. Lookup order: `qoderBridge.cliPath` → `QODER_CLI_PATH` → `PATH`. An invalid explicit path stops the search. Fix it or clear it.

**Signed in locally but seeing another account?** Priority is saved PAT in SecretStorage → `QODER_PERSONAL_ACCESS_TOKEN` → local login. Still overridden after clearing the saved PAT? Remove the host environment variable, restart the extension host and run `qodercli login`.

**Updated the CLI but models or streaming haven't changed?** The bridge doesn't install the CLI. Upgrade `qodercli` through its original installation channel, check its path and version in the Control Center, run `Developer: Reload Window`, then `Qoder: Refresh Model Catalog`. If the live catalog fails, the bridge tries `qodercli --list-models` before falling back to the built-in list.

</details>

<details>
<summary><strong>Development & packaging · Build a universal VSIX</strong></summary>

Use Node.js 22 and npm, as CI does.

```sh
npm ci
npx tsc --noEmit
npm test
npm run package
```

Tests use a fake `qodercli` and real loopback HTTP to exercise streaming, tool round trips, cancellation and cleanup. The packaging script checks the archive, excludes `node_modules`, `docs` and `README.en.md`, and rejects `--target`.

</details>

## License & disclaimer

[MIT](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE) · This unofficial bridge is maintained by the community. It is not affiliated with Qoder and does not represent the Qoder team.
