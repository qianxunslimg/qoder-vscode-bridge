# Qoder VS Code Bridge

An unofficial companion extension that connects Qoder Team / business accounts to VS Code's native Chat. It drives the local `qodercli` (`-p --input-format stream-json --output-format stream-json`) and a zero-dependency loopback HTTP MCP server to expose Qoder models and VS Code's native tool loop through a `LanguageModelChatProvider`, without bundling the Agent SDK or `node_modules`.

[中文](README.md) · [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)

> This is a community-maintained independent extension, not an official Qoder product, and it is not affiliated with the Qoder team. International Qoder Team currently has no primary official VS Code native chat plugin; this project fills that gap.

## Architecture and positioning

- **Native VS Code Chat**: registers a `LanguageModelChatProvider` for `vendor: qoder`, keeping the model picker, native tool approval, image paste, checkpoints, and inline edit.
- **Local `qodercli`**: the extension spawns `qodercli` directly, runs each session in an isolated temp working directory, and passes the real workspace path as prompt context. The model catalog comes from `qodercli --list-models`; login status comes from `qodercli status -o json`.
- **Loopback HTTP MCP server**: listens only on `127.0.0.1` with a random port and a random Bearer token verified in constant time; VS Code host tools suspend on `tools/call` until the host returns a result, then continue the same CLI session.
- **No built-in tool leaks**: every request uses `--tools "" --strict-mcp-config`; only host-provided tools are exposed over MCP, capped by `qoderBridge.maxNativeTools`. Without host tools there is no MCP server and no built-in tool can run.
- **Universal lightweight VSIX**: esbuild bundles a single CJS `out/extension.js` with no runtime npm dependencies, no `node_modules`, and no platform lock; works on Linux / macOS / Windows across architectures.

### Related options

- **ACP clients**: for a loop closer to the native Qoder CLI Agent, compare [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) / [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay). ACP clients need extra extensions and configuration and are still evolving; this extension integrates directly with VS Code's native Chat provider.
- **Saving main-model quota**: the author also maintains [ligong-qoder-mcp](https://github.com/qianxunslimg/ligong-qoder-mcp), which orchestrates an Architect plus parallel local `qodercli` (and pluggable `codex`) workers.

<table>
  <tr>
    <th width="39%">VS Code Chat</th>
    <th width="61%">Extension settings</th>
  </tr>
  <tr>
    <td valign="top"><img src="docs/images/qoder-team-chat.png" alt="Using Qoder Team models in VS Code Chat" width="100%"></td>
    <td valign="top"><img src="docs/images/model-catalog.png" alt="Qoder Control Center: extension configuration and model settings" width="100%"></td>
  </tr>
</table>

## Installation

Requirements:

- VS Code `1.106.0` or later.
- An executable `qodercli` on this machine, version `1.1.109` or later. The extension probes `--version` / `--help` and trims arguments to the flags the CLI supports.
- `qodercli` is logged in (`qodercli login`), or an optional Personal Access Token is provided. The extension does not download or install `qodercli`.

Steps:

1. Install and log in: `qodercli login`, or provide `QODER_PERSONAL_ACCESS_TOKEN`.
2. Download a `.vsix` from [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases) and run `Extensions: Install from VSIX...`.
3. Run `Developer: Reload Window`.
4. Open Chat and pick a model under `Qoder` (for example `Fast`).

If `qodercli` is not on `PATH`, set `qoderBridge.cliPath` or `QODER_CLI_PATH`. `~` expansion is supported.

### Remote development (WSL / SSH / Dev Containers)

The extension runs in the remote extension host (`extensionKind: workspace`). Install `qodercli` **inside the remote host / WSL environment** and make sure it is on that environment's `PATH`, with login state in that environment; a local Windows/macOS `qodercli` is not called by the remote extension host. You can set `qoderBridge.cliPath` to an absolute path in the remote environment.

## Authentication

- **Local login (recommended)**: reuse the state from `qodercli login`. Before each request the extension runs `qodercli status -o json` and checks `logged_in`.
- **Optional Personal Access Token**: run `Qoder: Set Personal Access Token` to store it in VS Code SecretStorage, or set the `QODER_PERSONAL_ACCESS_TOKEN` environment variable. When a PAT exists, the extension injects it into the child environment and skips the local login preflight; a PAT is not required.
- PATs and the random MCP token are never written to logs, error messages, or model prompts. Run `Qoder: Clear Personal Access Token` to remove it.

## Control Center and settings

Run `Qoder: Open Control Center` for a QuickPick menu: view login/CLI status, refresh the model catalog, set/clear the PAT, configure per-model reasoning effort and context window, open settings, or show logs.

Per-model overrides live in user setting `qoderBridge.modelOverrides` keyed by model ID (`reasoningEffort`, `contextWindow` in `1024`–`10000000`). Host tool approval remains under VS Code Chat; the extension adds no second permission system. The status bar shows locally accumulated credits; click it to open the Control Center.

| Setting | Default | Purpose |
| --- | --- | --- |
| `qoderBridge.cliPath` | `""` | Path to the `qodercli` executable; empty uses `QODER_CLI_PATH` or `PATH`. |
| `qoderBridge.modelOverrides` | `{}` | Per-model `reasoningEffort` / `contextWindow` overrides. |
| `qoderBridge.includePartialMessages` | `true` | Stream text and thinking deltas (thinking is shown when the host supports it). |
| `qoderBridge.nativeToolLoop` | `true` | Expose host tools over loopback MCP and continue the same CLI session; disabled requests are text-only with no host tools. |
| `qoderBridge.nativeToolResultTimeoutMs` | `300000` | Maximum wait for a host-tool result in ms, range `5000`-`1800000`; timeout cancels the request with a warning. |
| `qoderBridge.sdkIdleTimeoutMs` | `300000` | Idle timeout for `qodercli` progress in ms, range `30000`-`1800000`; paused while waiting on a host tool. |
| `qoderBridge.debugLogging` | `true` | Write metadata events to Output → Qoder Bridge; prompts, file contents, paths, tokens, and MCP tokens are omitted. |
| `qoderBridge.maxNativeTools` | `128` | Maximum host tools exposed to one request, range `8`-`128`; terminal and core tools win, and truncation warns once per limit. |
| `qoderBridge.maxInlineReferenceChars` | `24000` | Maximum characters copied into the prompt for selections/pasted text, range `0`-`100000`. |

### Files, images, and tools

- Selections and pasted text are sent as bounded context; whole files rely on on-demand host tools, plus a read-only workspace `qoder_read_file` fallback.
- Images are sent as base64 content blocks to `qodercli` (use a vision-capable model such as `-m Fast`); the legacy CLI `ImageUnderstand` tool is disabled via `--disallowed-tools`.
- Host tools come from the VS Code LM API; the extension exposes them with MCP `alwaysAllow` / `toolOverrides` and resumes the same session after the host's native tool loop returns a result. Expired sessions fall back to a reconstructed text transcript without replaying side-effectful tool calls.
- Cancellation sends SIGTERM (the CLI receives MCP `notifications/cancelled`), then SIGKILLs the process group after a grace period, and closes the loopback server and temp working directory.

### Usage note

Credits shown in the status bar and Control Center come from each `qodercli` `result` event's `result.total_credits` and are a **local session telemetry sum**, not an organization-wide quota/billing view. Full organization quota requires a Qoder service quota endpoint; this extension does not scrape or fabricate one. The local sum can be reset from the Control Center.

## Troubleshooting

- **Missing or outdated `qodercli`**: install `1.1.109+` and ensure it is on `PATH`, or set `qoderBridge.cliPath` / `QODER_CLI_PATH`; check `qodercli --version` and `qodercli status`.
- **Not logged in**: run `qodercli login` in the same environment as the extension, or set a PAT. Logs explain preflight failures without including tokens.
- **Empty/offline model catalog**: the extension falls back to the built-in `Auto` / `Ultimate` / `Fast` / `Efficient` list; run `Qoder: Refresh Model Catalog` to probe again (cached by CLI path, version, and auth identity).
- **Trimmed or timed-out tools**: host tools above `qoderBridge.maxNativeTools` are truncated with a one-time warning; raise `qoderBridge.nativeToolResultTimeoutMs` for slow tools or adjust `qoderBridge.sdkIdleTimeoutMs` for silent streams. Confirm a running tool's state before retrying.
- **Unavailable over WSL/SSH**: verify `qodercli` is installed and logged in on the remote host, not only locally.
- **VSIX packaging**: `npm run package` creates a universal VSIX (`--target` / `VSIX_TARGET` are rejected); the script rejects `node_modules`, `.playwright-mcp`, `docs`, `README.en.md`, source maps, and other unwanted entries, and enforces size and required entries (`extension/out/extension.js`, `extension/readme.md`, `extension/media/**`).

## Development and verification

Building and packaging from source requires Node.js 22 or later and npm; installing the `.vsix` does not require a separate Node.js.

```sh
npm install
npm run check
npm test
npm run package
```

`npm test` covers protocol arguments, loopback MCP auth/cancellation/suspended calls, child-process cancellation and cleanup, model catalog, Control Center, status bar, packaging hygiene, and esbuild single-file size. Tests use a deterministic fake `qodercli` executable and a real local loopback HTTP server. The real-account smoke test (uses a small amount of quota) uses local login or a PAT:

```sh
npm run smoke
# or specify CLI / PAT
QODER_CLI_PATH=/path/to/qodercli QODER_PERSONAL_ACCESS_TOKEN='your PAT' npm run smoke
```

`smoke` drives the real `CliSession` + `LoopbackMcpServer` with `-m Fast`: text reply, `bridge_ping` MCP round trip, `--tools ""` with only `bridge_ping` exposed, and process cleanup with no leftover `qodercli`.

Press `F5` to start an Extension Development Host.

## License

MIT
