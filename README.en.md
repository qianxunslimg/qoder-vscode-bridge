# Qoder VS Code Bridge

An unofficial companion extension that connects Qoder Team / business accounts to VS Code's native Chat. Install the extension, choose a Qoder model in the model picker, and start chatting.

[中文](README.md) · [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)

> This is a community-maintained independent extension, not an official Qoder product, and it is not affiliated with the Qoder team. International Qoder Team currently has no primary official VS Code native chat plugin; this project fills that gap.

## Project Status & Alternatives

This extension remains usable, and forks/PRs are welcome; it is now in low-frequency maintenance mode. Here is an honest summary of why, and what to try instead:

- **Why development is slowing down**: maintaining a dual-layer bridge between the Qoder Agent SDK's internal loop and VS Code's Language Model Provider API is fragile. It flattens conversation history and tool semantics, runs into host tool-count caps, and ships a ~78MB single-platform worker runtime. Piling on more features now costs more maintenance than it returns.
- **If you need native VS Code Chat**: this bridge remains useful when you specifically need VS Code native Copilot Chat's model picker, native image paste, checkpoints, or inline edit.
- **ACP Client alternatives**: for a loop closer to the native Qoder CLI Agent, you can compare ACP clients:
  - [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) · [Marketplace: ACP Client](https://marketplace.visualstudio.com/items?itemName=formulahendry.acp-client) (includes a Qoder CLI preset; `0.2.0` does not yet support image attachments)
  - [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay) (full-featured, supports image attachments, diff preview, and a built-in editor MCP server; add Qoder CLI as a custom agent)
  - ACP clients are still evolving and may still have rough edges or compatibility quirks in practice. Quick config reference:
    ```sh
    QODER_PERSONAL_ACCESS_TOKEN='your PAT' npx --yes @qoder-ai/qodercli@latest --acp
    ```
- **Saving main-model quota**: the author also maintains [ligong-qoder-mcp](https://github.com/qianxunslimg/ligong-qoder-mcp), which orchestrates an Architect plus parallel local `qodercli` (and pluggable `codex`) workers to save main-model quota.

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

## Positioning and related projects

- **Qoder Team / business accounts**: for users on Qoder Team or business accounts who want Qoder models in VS Code's native Chat. It does not provide account provisioning, token issuance, or an enterprise proxy.
- **Standalone Qoder IDE**: the official standalone IDE is a full client; this extension does not provide an IDE or replace official clients. Prefer official products when they already work for you.
- **JetBrains plugin**: the official JetBrains plugin targets JetBrains IDEs; this extension only integrates with VS Code's Language Model Chat Provider and native tool loop.
- **`qoder --acp` + ACP Client**: a general way to bridge Qoder CLI/ACP into editors through the Agent Client Protocol, usually requiring an extra ACP extension and CLI configuration. This extension registers a VS Code Chat provider through the Qoder Agent SDK directly, with no CLI to launch or ACP extension to install. Prefer the ACP Client above when you want a loop closer to the native Qoder CLI Agent.

## Installation

Requires VS Code `1.106.0` or later. Building/packaging from source requires Node.js 22 or later and npm (the packaging toolchain relies on Node 22's `require(esm)` support); installing the `.vsix` does not require a separate Node.js installation.

1. Download a `.vsix` from [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases).
2. Run `Extensions: Install from VSIX...` in VS Code.
3. Run `Developer: Reload Window`.

### Platform-specific VSIX packaging

The Qoder Agent SDK's bundled worker runtime (`node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/runtime-info.json`) is platform-specific; in a Linux install the dependency currently ships a `linux-x64` runtime, so check the `target` recorded in your host's `runtime-info.json`. The packaging script reads that metadata:

- `npm run package` by default creates a VSIX without a platform suffix in its filename, but the bundled worker still matches the host where dependencies were installed; installing it on another platform may fail to start.
- To declare a platform explicitly, use `npm run package -- --target linux-x64` or `VSIX_TARGET=linux-x64 npm run package`. The explicit target must match the bundled worker runtime `target`, or packaging fails loudly instead of silently shipping `linux-x64` binaries in a macOS/Windows/arm64 VSIX.
- For macOS, Windows, or arm64 releases, run `npm install` on the matching platform/environment and package there.
- The VSIX published in GitHub Releases is built on Linux x64 CI and bundles the `linux-x64` worker runtime; macOS, Windows, or arm64 users should build on their target platform.

To package from source:

```sh
npm install
npm run package
```

## Authentication and first run

Authentication is currently PAT-only: run `Qoder: Set Personal Access Token` to store the token in VS Code SecretStorage; when no stored token is present, it falls back to the `QODER_PERSONAL_ACCESS_TOKEN` environment variable (also used by development scripts and smoke tests). Account passwords and OAuth login are not supported:

1. Run `Qoder: Set Personal Access Token`. The token is stored in VS Code SecretStorage.
2. Open Chat and choose a model under `Qoder`.
3. Run `Qoder: Refresh Model Catalog` when the model list is stale.
4. Run `Qoder: Open Control Center` to inspect usage and model capabilities.

There is no need to type `@qoder`. Run `Qoder: Clear Personal Access Token` to remove the token.

## What it supports

- VS Code's native Chat and model picker.
- Account-backed model discovery with per-model context and reasoning settings.
- File, selection, pasted-text, and image references.
- VS Code host tools such as Bash, Read, and Edit, with results returned to the same session.
- Account usage, plan, and expiry information when returned by the service.
- Used / total credits in the status bar; click to open the control center.

## Control Center and host tools

Runtime settings are available in VS Code's Qoder Bridge settings. Context and reasoning controls on model cards are stored by model ID, so switching projects or conversations does not reset them.

VS Code Chat controls approval for host tools; the extension has no second permission setting. When Chat supplies no host tools, the request is text-only and cannot invoke SDK built-in tools.

### Tool limits and warnings

- The host tools available to a request are supplied by the VS Code Language Model API (`vscode.lm` / Chat); the extension does not bypass host limits or invoke SDK built-in tools.
- The extension caps the tool list with `qoderBridge.maxNativeTools` (default `91`, range `8`–`128`) and prioritizes `run_in_terminal`, `get_terminal_output`, and core coding tools. When the VS Code LM API supplies more host tools than the limit, the extension shows one VS Code warning for that limit (reporting the host tool count, the limit, and the number exposed) and logs a `native_tools_truncated` debug event; the same limit is not warned repeatedly. Check Output → Qoder Bridge to confirm the session's actual tool count.
- If a host tool does not return within `qoderBridge.nativeToolResultTimeoutMs`, VS Code shows a warning but the tool is not killed automatically; verify its status before retrying.
- If VS Code or Chat does not supply expected tools, check Chat/Agent mode and other installed extensions; that list comes from the host LM API, not an internal extension toolset.

## Settings

Search for `Qoder Bridge` in VS Code Settings or edit user settings directly.

| Setting | Default | Purpose |
| --- | --- | --- |
| `qoderBridge.modelOverrides` | `{}` | Per-model context and reasoning overrides. |
| `qoderBridge.maxTurns` | `100` | Maximum Agent-loop turns for one request. |
| `qoderBridge.includePartialMessages` | `true` | Stream text deltas when available. |
| `qoderBridge.showActivity` | `true` | Show tool, task, retry, and completion summaries. |
| `qoderBridge.nativeToolLoop` | `true` | Use VS Code's native tool loop. |
| `qoderBridge.nativeToolResultTimeoutMs` | `300000` | Maximum wait for a host-tool result, in milliseconds. Range `5000`-`1800000`. |
| `qoderBridge.sdkIdleTimeoutMs` | `300000` | Maximum wait without meaningful model progress, in milliseconds; does not limit running host tools. |
| `qoderBridge.debugLogging` | `true` | Log loop metadata to Output → Qoder Bridge without prompts, file contents, or tokens. |
| `qoderBridge.maxNativeTools` | `91` | Maximum host tools exposed to one request; extras are trimmed with a one-time warning per limit while keeping terminal and core tools. Range `8`-`128`. |
| `qoderBridge.maxInlineReferenceChars` | `24000` | Maximum selected or pasted characters copied into the prompt. |

## Files and images

- Selected text and pasted text are sent as bounded context.
- Whole files are normally read on demand by VS Code's `read_file` tool.
- Images require a vision-capable model in the account catalog.
- The `qoder_read_file` fallback only reads UTF-8 files inside the current workspace.

## Troubleshooting

- **Empty model catalog:** configure the PAT, then run `Qoder: Refresh Model Catalog`.
- **Missing images or references:** use a vision-capable model; whole-file references depend on VS Code's `read_file` tool, and the fallback cannot read outside the workspace.
- **Trimmed or missing tools:** host tools come from the VS Code LM API and are capped by `qoderBridge.maxNativeTools` with a one-time warning when exceeded; raise the limit or check whether Chat/other extensions provide the tools.
- **Long-running tools:** increase `qoderBridge.nativeToolResultTimeoutMs` for slow host tools, or adjust `qoderBridge.sdkIdleTimeoutMs` for a silent model stream. Enable debug logging to inspect the wait boundary.
- **`session expired`:** wait for or cancel the running host tool, then use Chat's retry action.
- **Cross-platform VSIX builds:** see “Platform-specific VSIX packaging”; reinstall dependencies on the target platform and use a matching `--target` / `VSIX_TARGET`.

## Development

Requires Node.js 22 or later (`require(esm)`).

```sh
npm install
npm test
npm run package
```

Press `F5` to start an Extension Development Host. Real-account smoke tests read the PAT from the environment, for example:

```sh
QODER_PERSONAL_ACCESS_TOKEN='your PAT' npm run catalog:smoke
```

## License

MIT
