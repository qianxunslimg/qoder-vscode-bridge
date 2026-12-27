# Qoder VS Code Bridge

把 Qoder Team / 企业（business）账号接入 VS Code 原生 Chat 的非官方伴侣扩展。它通过本机 `qodercli`（`-p --input-format stream-json --output-format stream-json`）和一个零依赖回环 HTTP MCP 服务器，把 Qoder 模型与原生工具循环提供给 `LanguageModelChatProvider`，无需打包 Agent SDK 或 `node_modules`。

[English](README.en.md) · [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)

> 本项目是社区维护的独立扩展，不是 Qoder 官方产品，也不代表 Qoder 团队。国际版 Qoder Team 目前没有官方 VS Code 原生 Chat 插件，本扩展用于填补这一空缺。

## 架构与定位

- **原生 VS Code Chat**：注册 `vendor: qoder` 的 `LanguageModelChatProvider`，保留模型选择器、原生工具审批、图片粘贴、checkpoints 与 inline edit。
- **本机 `qodercli`**：扩展直接启动 `qodercli` 子进程，每次会话使用隔离的临时工作目录，真实工作区路径作为 prompt 上下文传入。模型目录来自 `qodercli --list-models`，登录状态来自 `qodercli status -o json`。
- **回环 HTTP MCP 服务器**：仅在 `127.0.0.1` 随机端口监听，使用随机 Bearer Token（常量时间比较）鉴权；VS Code 宿主工具通过 `tools/call` 挂起等待宿主结果，再回传给同一个 CLI 会话。
- **零内置工具泄漏**：所有请求都带 `--tools "" --strict-mcp-config`；只有宿主提供的工具才通过 MCP 暴露，且受 `qoderBridge.maxNativeTools` 限制。没有宿主工具时不会暴露任何 MCP 服务器，也不会有内置工具可用。
- **通用轻量 VSIX**：esbuild 打包为单个 CJS `out/extension.js`，无运行时 npm 依赖、无 `node_modules`、无平台锁定，适用于 Linux / macOS / Windows 与各架构。

### 相关方案

- **ACP Client**：如果更偏好接近原生 Qoder CLI Agent 循环，可尝试 [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) / [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay)。ACP 客户端需要额外扩展与配置，且仍在演进；本扩展直接接入 VS Code 原生 Chat Provider。
- **节省主模型额度**：作者另维护了 [ligong-qoder-mcp](https://github.com/qianxunslimg/ligong-qoder-mcp)，通过 Architect 编排并行本地 `qodercli`（以及可插拔的 `codex`）worker。

<table>
  <tr>
    <th width="39%">VS Code Chat</th>
    <th width="61%">插件配置</th>
  </tr>
  <tr>
    <td valign="top"><img src="docs/images/qoder-team-chat.png" alt="在 VS Code Chat 中使用 Qoder Team 模型" width="100%"></td>
    <td valign="top"><img src="docs/images/model-catalog.png" alt="Qoder 控制中心：插件配置与模型设置" width="100%"></td>
  </tr>
</table>

## 安装

要求：

- VS Code `1.106.0` 或更高版本。
- 本机可执行的 `qodercli`，版本 `1.1.109` 或更高。扩展会探测 `--version` / `--help`，按实际支持的参数裁剪启动参数。
- `qodercli` 已完成登录（`qodercli login`），或提供可选的 Personal Access Token。扩展不会下载或安装 `qodercli`。

安装步骤：

1. 安装并登录 `qodercli`：`qodercli login`，或准备 `QODER_PERSONAL_ACCESS_TOKEN`。
2. 从 [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases) 下载 `.vsix`，执行 `Extensions: Install from VSIX...`。
3. 执行 `Developer: Reload Window`。
4. 打开 Chat，在模型选择器中选择 `Qoder` 下的模型（例如 `Fast`）。

`qodercli` 不在默认 `PATH` 时，可设置 `qoderBridge.cliPath` 或 `QODER_CLI_PATH`。扩展支持 `~` 展开。

### 远程开发（WSL / SSH / Dev Container）

扩展运行在远程扩展宿主（`extensionKind: workspace`）。`qodercli` 必须安装在**远程主机 / WSL 环境**中并可在该环境的 `PATH` 找到，登录状态也属于远程主机；本机 Windows/macOS 的 `qodercli` 不会被远程扩展宿主调用。可把 `qoderBridge.cliPath` 配置为远程环境中的绝对路径。

## 认证

- **本机登录（推荐）**：直接复用 `qodercli login` 的登录状态。每次请求前扩展会调用 `qodercli status -o json` 检查 `logged_in`。
- **可选 Personal Access Token**：执行 `Qoder: Set Personal Access Token` 保存到 VS Code SecretStorage，或设置 `QODER_PERSONAL_ACCESS_TOKEN` 环境变量。若存在 PAT，扩展会注入 `QODER_PERSONAL_ACCESS_TOKEN` 给子进程，并跳过本机登录预检；无需 PAT 也能正常工作。
- PAT 与随机 MCP Token 不会写入日志、错误消息或模型 prompt。清除令牌执行 `Qoder: Clear Personal Access Token`。

## 控制中心与设置

执行 `Qoder: Open Control Center` 打开 QuickPick 菜单，可进行：查看登录/CLI 状态、刷新模型目录、设置/清除 PAT、配置按模型的推理强度与上下文窗口、打开设置、查看日志。

模型覆盖项保存在用户设置的 `qoderBridge.modelOverrides` 中，按模型 ID 保存 `reasoningEffort` 与 `contextWindow`（`1024`–`10000000`）。宿主工具的审批仍由 VS Code Chat 控制，扩展不提供第二套权限体系。状态栏显示扩展本地累计的 credits，点击可打开控制中心。

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `qoderBridge.cliPath` | `""` | `qodercli` 可执行文件路径；留空时使用 `QODER_CLI_PATH` 或搜索 `PATH`。 |
| `qoderBridge.modelOverrides` | `{}` | 按模型保存 `reasoningEffort` / `contextWindow`。 |
| `qoderBridge.includePartialMessages` | `true` | 流式转发文本与思考增量（宿主支持时显示思考）。 |
| `qoderBridge.nativeToolLoop` | `true` | 通过回环 MCP 暴露宿主工具并继续同一 CLI 会话；关闭后请求仅文本、不暴露宿主工具。 |
| `qoderBridge.nativeToolResultTimeoutMs` | `300000` | 等待宿主工具结果的最长时间（毫秒），范围 `5000`-`1800000`；超时取消本次请求并提示。 |
| `qoderBridge.sdkIdleTimeoutMs` | `300000` | `qodercli` 无有效进展的超时（毫秒），范围 `30000`-`1800000`；等待宿主工具期间暂停计时。 |
| `qoderBridge.debugLogging` | `true` | 向“输出 → Qoder Bridge”写入元数据日志；不记录 prompt、文件内容、路径、令牌或 MCP Token。 |
| `qoderBridge.maxNativeTools` | `128` | 单次请求暴露的宿主工具上限，范围 `8`-`128`；优先保留终端与核心工具，超限时按上限仅警告一次。 |
| `qoderBridge.maxInlineReferenceChars` | `24000` | 将选区/粘贴文本直接放入 prompt 的字符上限，范围 `0`-`100000`。 |

### 文件、图片与工具

- 选区和粘贴文本作为有界上下文传入；完整文件依赖宿主工具按需读取，另保留只读工作区 `qoder_read_file` 回退工具。
- 图片以 base64 content block 传给 `qodercli`（`-m Fast` 等支持视觉的模型可用）；旧版 CLI 的 `ImageUnderstand` 工具被 `--disallowed-tools` 禁用。
- 宿主工具来自 VS Code LM API；扩展通过 MCP 的 `alwaysAllow` / `toolOverrides` 暴露工具，等待宿主原生工具循环返回结果后继续同一会话。若会话已过期，会回退为重建的文本转录，不重放有副作用的工具调用。
- 取消请求时先发送 SIGTERM（CLI 会收到 MCP `notifications/cancelled`），宽限期后 SIGKILL 整个进程组，并关闭回环服务器与临时工作目录。

### 用量说明

状态栏与控制中心显示的 credits 来自每次 `qodercli` `result` 事件中的 `result.total_credits`，是**本地会话遥测累计值**，不是组织级配额/账单总览。组织完整配额需要 Qoder 服务端配额接口；本扩展不抓取或伪造该接口。可在控制中心重置本地累计值。

## 常见问题

- **找不到或版本过旧 `qodercli`**：安装 `1.1.109+` 并确认在 `PATH`，或设置 `qoderBridge.cliPath` / `QODER_CLI_PATH`；执行 `qodercli --version` 与 `qodercli status` 检查。
- **未登录**：在运行扩展的同一环境执行 `qodercli login`，或设置 PAT。日志会提示预检失败原因但不会包含令牌。
- **模型目录为空/离线**：扩展会回退到内置的 `Auto` / `Ultimate` / `Fast` / `Efficient` 列表；执行 `Qoder: Refresh Model Catalog` 重新探测（目录按 CLI 路径、版本与认证身份缓存）。
- **工具被裁剪或超时**：宿主工具超过 `qoderBridge.maxNativeTools` 会截断并警告一次；慢工具可提高 `qoderBridge.nativeToolResultTimeoutMs`，长时间无输出可调整 `qoderBridge.sdkIdleTimeoutMs`。重试前先确认运行中的工具状态。
- **WSL/SSH 中不可用**：确认 `qodercli` 安装在远程主机并已登录，而不是只装在本地客户端。
- **打包 VSIX**：`npm run package` 生成通用 VSIX（不再允许 `--target` / `VSIX_TARGET`）；脚本会拒绝 `node_modules`、`.playwright-mcp`、`docs`、`README.en.md`、source map 等条目，并强制校验大小与必需文件（`extension/out/extension.js`、`extension/readme.md`、`extension/media/**`）。

## 开发与验证

从源码运行测试与打包需要 Node.js 22 或更高版本及 npm；仅安装 `.vsix` 使用不需要单独安装 Node.js。

```sh
npm install
npm run check
npm test
npm run package
```

`npm test` 覆盖协议参数、回环 MCP 鉴权/取消/并发挂起、子进程取消与清理、模型目录、控制中心、状态栏、打包卫生、esbuild 单文件体积等；测试使用确定性的假 `qodercli` 可执行文件与真实本地回环 HTTP。真实账号 smoke（消耗少量额度）使用本机登录或 PAT：

```sh
npm run smoke
# 或指定 CLI / PAT
QODER_CLI_PATH=/path/to/qodercli QODER_PERSONAL_ACCESS_TOKEN='你的PAT' npm run smoke
```

`smoke` 使用 `-m Fast` 驱动真实的 `CliSession` + `LoopbackMcpServer`：验证文本回复、`bridge_ping` MCP 往返、`--tools ""` 与仅暴露 `bridge_ping`、进程清理，无残留 `qodercli`。

按 `F5` 可启动 Extension Development Host。

## 许可证

MIT
