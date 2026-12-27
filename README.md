<div align="center">

<img src="media/icon.png" width="88" height="88" alt="Qoder Team Bridge" />

# Qoder Team Bridge for VS Code Chat

**把 Qoder Team / 企业账号搬进 VS Code 原生 Copilot Chat。** 复用本机 `qodercli`，零运行时 npm 依赖，通用包仅 **61.8 KB**。

[简体中文](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.md) | [English](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.en.md)

[![Release v2.0.0](https://img.shields.io/github/v/release/qianxunslimg/qoder-vscode-bridge?color=2563eb)](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)
[![VSIX 61.8 KB](https://img.shields.io/badge/VSIX-61.8_KB-0d9488)](https://github.com/qianxunslimg/qoder-vscode-bridge/releases/tag/v2.0.0)
![Zero Runtime Deps](https://img.shields.io/badge/Zero-Runtime_Deps-0d9488)
![VS Code >= 1.106.0](https://img.shields.io/badge/VS_Code-%3E%3D_1.106.0-007acc)
[![CI](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/License-MIT-10b981)](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE)

[三步上手](#quickstart) • [看效果](#features) • [架构](#architecture) • [怎么选](#compare) • [设置与排障](#reference)

</div>

---

**已经在终端登过 Qoder，为什么还要为它换个聊天窗口？**

它直接复用你本机官方 `qodercli` 负责对话，再通过一个零依赖的回环 HTTP MCP 服务器把工具调用交还给 VS Code——**整个扩展包只有 61.8 KB**，零运行时 npm 依赖、`npm audit` 0 漏洞，Linux / macOS / Windows 通用，模型更新直接跟着你的 `qodercli` 走，聊天体验 **100% 原生**。

<a id="quickstart"></a>
## 三步上手

**需要 VS Code `>= 1.106.0`，能打开 Copilot Chat。**

1. **登录。** 在运行扩展的机器上安装官方 `qodercli`（建议 `1.1.109` 或更高），执行 `qodercli login`。已经登录？跳过这步。
2. **装扩展。** 从 [GitHub Releases · 最新版 v2.0.0](https://github.com/qianxunslimg/qoder-vscode-bridge/releases/tag/v2.0.0) 下载 `.vsix`，在命令面板执行 `Extensions: Install from VSIX...`。也可查看 [Marketplace](https://marketplace.visualstudio.com/items?itemName=qianxunslimg.qoder-vscode-bridge) 上架版本。
3. **换模型，不换窗口。** 打开 Chat，在模型选择器的 **Qoder** 分组下选一个模型。选中一段代码，试试问：「哪个分支还没测到？帮我补个最小用例。」

> **SSH / WSL / Dev Container**：扩展运行在工作区端（`extensionKind: ["workspace"]`）。`qodercli` 也得装在远端。没法在远端登录？用 `Qoder: Set Personal Access Token` 配置 PAT，替代登录，不替代 CLI。

<p align="center">
  <img src="https://raw.githubusercontent.com/qianxunslimg/qoder-vscode-bridge/main/docs/images/qoder-team-chat.png" width="450" alt="VS Code 原生 Chat 模型选择器里的 Qoder 分组与 1M 上下文选项" />
  <br /><sub>就在原来的模型菜单里。可选模型和上下文窗口以你的账号为准。</sub>
</p>

<a id="features"></a>
## 用起来，顺手在哪？

- **改坏了？回到检查点。** 粘贴截图、看行内 diff、从同一栏开关工具，审批和检查点都留在 Copilot Chat。
- **不用等整段吐完。** 文本边生成边显示，宿主支持时还能看思考增量。即使 `--help` 没列出 `--include-partial-messages`，扩展也会用哨兵参数 `--bridge-probe-end` 探测解析器，确认支持才启用。
- **「刚才那张图呢？」** 视觉模型能看到本轮图片，还会带上紧邻上一轮用户消息里的图片（历史图片最多 **2 张，合计 4 MiB**）。更早的图片不再重发。
- **长对话给足空间。** 按模型输入容量给提示词分配 **48K–750K 字符**。工具会话失效时，恢复用的工具上下文最多 **16K 字符**，不会重放已经执行的操作。

### 点一下状态栏，看看用的是谁的额度

**`Qoder 已用 X / Y`** 显示实际用量与总额。正常每 **5 分钟**刷新，失败后自动退避。点击即可打开控制中心 Webview：先显示缓存，再后台探测，单项探测 **15 秒**超时。

| 看哪里 | 能做什么 |
| :--- | :--- |
| 两行认证 | **本地 qodercli** 默认生效，**PAT 令牌** 可选覆盖。本地状态检查会排除 PAT，两个身份不会混在一起。 |
| 模型卡片 | 看账号实时返回的上下文（如 **1M tokens**）、推理和视觉能力。窗口和推理强度默认选最高可用档，可逐个调低或重置。 |
| 企业配额条 | 看组织资源包或个人配额。暂时取不到明细时，单独显示本地会话 credits，不拿它冒充企业用量。 |
| 高级设置 | 默认折叠。需要改超时、工具上限或日志时再展开。 |

<a id="architecture"></a>
## 一次对话，三条路径

```mermaid
flowchart LR
    Chat["VS Code Copilot Chat"] <--> Bridge["qoder-vscode-bridge (61.8 KB)"]
    Bridge <-->|"stream-json"| CLI["官方本机 qodercli"]
    Bridge <--> MCP["回环 HTTP MCP (127.0.0.1:0, Bearer)"] <--> CLI
    Bridge -.-> Meta["--sdk · 模型与配额 · 零 credits"] -.-> CLI
    CLI <--> Cloud["Qoder Cloud"]
```

- **对话**：每个新用户回合启动独立的 `qodercli -p --input-format stream-json --output-format stream-json` 进程。
- **工具**：只有 VS Code 提供工具时才启动 MCP。`tools/call` 等待宿主审批和执行，结果回到**同一个 CLI 进程**，不用为每次读文件重启。
- **查询**：`qodercli --sdk` 通过 `daemon.get_models` 和 `daemon.get_usage_info` 取目录与配额，不发聊天请求，不消耗模型额度。这里的 `--sdk` 是 CLI 参数，不是内置 SDK。

### 安全与隐私

- **只听回环地址。** `127.0.0.1:0` 由系统分配端口，每次生成随机 Bearer 令牌，使用 `crypto.timingSafeEqual` 做常量时间比较。
- **空目录启动，不等于离线。** CLI 的 `cwd` 是空临时目录；工作区路径会进入提示词，对话和所附内容仍会发往 Qoder Cloud。取消先发 `SIGTERM`，必要时再发 `SIGKILL`。
- **工具由 VS Code 把关。** CLI 支持时传入 `--tools "" --strict-mcp-config` 和 `--disallowed-tools ImageUnderstand`，图片直接作为消息内容发送。
- **密钥不进日志。** 通过命令保存的 PAT 放在 VS Code SecretStorage，控制中心遮盖邮箱。桥接诊断只记元数据和长度，不记密钥、提示词正文、文件内容或路径。

<a id="compare"></a>
## 该选哪个？

| 你想要的是… | 选它 |
| :--- | :--- |
| 继续用原生 Copilot Chat，只把模型换成 Qoder | **[qoder-vscode-bridge](https://github.com/qianxunslimg/qoder-vscode-bridge)** |
| 独立的 ACP 面板，或更看重持久会话 | 对比 [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) 和 [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay) 的会话支持 |
| 让 Antigravity / Claude / Codex 当主脑，把重活交给 `qodercli`，省下主脑额度 | 姊妹项目 **[ligong-qoder-mcp](https://github.com/qianxunslimg/ligong-qoder-mcp)**：隔离 Git worktree 写代码，只读沙箱做重审查 |

**选原生 Chat 的代价：** 新用户回合要冷启动 CLI（约 **2.5 秒**，视机器而定）。常驻进程是后续方向，v2.0.0 还没有。原生工具循环逐个接回 HTTP MCP 调用结果，串行跑一长串工具时，等待时间会叠加。

> 看到 **128 tools**？这是 VS Code 对工具总数的提示。桥接只注册 **1 个**工具：只读工作区文本文件的 `qoder_read_file`。扩展另有单次请求裁剪提示，两者怎么区分见下方 FAQ。

---

<a id="reference"></a>
## 设置与排障

<details>
<summary><strong>全部设置 · qoderBridge.*</strong></summary>

| 设置 | 类型 | 默认值 | 用途与范围 |
| :--- | :--- | :--- | :--- |
| `qoderBridge.cliPath` | `string` | `""` | CLI 可执行文件路径；留空依次查 `QODER_CLI_PATH`、`PATH`。 |
| `qoderBridge.modelOverrides` | `object` | `{}` | 按模型 ID 保存 `contextWindow`、`contextWindowPolicy`、`reasoningEffort`。 |
| `qoderBridge.includePartialMessages` | `boolean` | `true` | 支持时流式显示文本与思考增量。 |
| `qoderBridge.nativeToolLoop` | `boolean` | `true` | 通过回环 MCP 接入 VS Code 工具；关闭后不提供宿主工具。 |
| `qoderBridge.nativeToolResultTimeoutMs` | `number` | `300000` | 等待宿主工具结果，`5000`–`1800000` 毫秒。 |
| `qoderBridge.sdkIdleTimeoutMs` | `number` | `300000` | CLI 无有效进展的时限，`30000`–`1800000` 毫秒；等待宿主工具时暂停。 |
| `qoderBridge.debugLogging` | `boolean` | `true` | 在「输出 → Qoder Bridge」记录诊断元数据。 |
| `qoderBridge.maxNativeTools` | `number` | `128` | 每次请求最多暴露 `8`–`128` 个工具，优先保留终端和核心编码工具。 |
| `qoderBridge.maxInlineReferenceChars` | `number` | `24000` | 选区或粘贴文本的内联上限，`0`–`100000` 字符。 |

</details>

<details>
<summary><strong>命令面板与控制中心快捷入口</strong></summary>

点状态栏的 **Qoder** 打开控制中心，或在命令面板搜索 `Qoder`。

| 命令面板 | 命令 ID | 用途 |
| :--- | :--- | :--- |
| `Qoder: Open Control Center` | `qoderBridge.openControlCenter` | 查看账号、调整模型和高级设置。 |
| `Qoder: Show Usage` | `qoderBridge.showUsage` | 打开同一面板查看用量。 |
| `Qoder: Refresh Model Catalog` | `qoderBridge.refreshModels` | 重新拉取当前账号的模型。 |
| `Qoder: Set Personal Access Token` | `qoderBridge.setPat` | 保存或更换 PAT。 |
| `Qoder: Clear Personal Access Token` | `qoderBridge.clearPat` | 删除已保存的 PAT。 |

</details>

<details>
<summary><strong>FAQ · 工具超限、找不到 CLI、账号不对、升级后没变化</strong></summary>

**128 tools，关哪些？** 在 Chat 工具栏取消本次用不到的工具或 MCP 服务。如果提示里写着 `qoderBridge.maxNativeTools`，才是桥接在裁剪本次请求；同一上限只提醒一次。调高它不能绕过 VS Code 的限制。

**`qodercli not found`？** 在扩展所在环境执行 `qodercli --version` 和 `qodercli status -o json`。查找顺序是 `qoderBridge.cliPath` → `QODER_CLI_PATH` → `PATH`。显式路径无效时不会继续搜索，请改正或清空。

**本地已登录，为什么用的不是这个账号？** 优先级是 SecretStorage 里的 PAT → 环境变量 `QODER_PERSONAL_ACCESS_TOKEN` → 本地登录。清除已保存的 PAT 后仍被覆盖？移除宿主环境变量，重启扩展宿主，再执行 `qodercli login`。

**更新 CLI 后，模型或流式输出没变化？** 扩展不代装 CLI。用原安装渠道升级 `qodercli`，核对控制中心的路径和版本，执行 `Developer: Reload Window`，再运行 `Qoder: Refresh Model Catalog`。实时目录不可用时会尝试 `qodercli --list-models`，再回退到内置列表。

</details>

<details>
<summary><strong>开发与打包 · 从源码生成通用 VSIX</strong></summary>

使用 Node.js 22 和 npm，与 CI 一致。

```sh
npm ci
npx tsc --noEmit
npm test
npm run package
```

测试用模拟的 `qodercli` 和真实回环 HTTP 验证流式输出、工具往返、取消与清理。打包脚本检查产物，不打入 `node_modules`、`docs` 或 `README.en.md`，也不接受 `--target`。

</details>

## 许可与声明

[MIT](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE) · 社区独立维护的非官方桥接扩展，不隶属于 Qoder，也不代表 Qoder 团队。
