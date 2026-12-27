<div align="center">

<img src="media/icon.png" width="88" height="88" alt="Qoder Team Bridge" />

# Qoder Team Bridge for VS Code Chat

[简体中文](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.md) | [English](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/README.en.md)

**换个模型就行，聊天窗口不用搬家。**

把 Qoder Team / 企业账号接进 VS Code 原生 Copilot Chat。`qodercli` 负责跟模型聊，VS Code 负责把改动摊给你看。

[![Release](https://img.shields.io/github/v/release/qianxunslimg/qoder-vscode-bridge?color=2563eb)](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)
[![CI](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qianxunslimg/qoder-vscode-bridge/actions/workflows/ci.yml)
![VS Code >= 1.106.0](https://img.shields.io/badge/VS_Code-%3E%3D_1.106.0-007acc)
![Zero Runtime Deps](https://img.shields.io/badge/Zero-Runtime_Deps-0d9488)
[![MIT](https://img.shields.io/badge/License-MIT-10b981)](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE)

[三步上手](#quickstart) • [界面预览](#preview) • [好用在哪](#features) • [工作原理](#architecture) • [怎么选](#compare) • [设置与排障](#reference)

</div>

---

<a id="quickstart"></a>
## 🚀 三步上手

准备好 **VS Code `>= 1.106.0`**，能打开 Copilot Chat 就可以开工。

1. **登一次。** 在运行扩展的机器上安装官方 `qodercli`，执行 `qodercli login`。终端里已经登过？省一步。
2. **装扩展。** 从 [GitHub Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases) 下载 `.vsix`，在命令面板运行 `Extensions: Install from VSIX...`。也可以去 [Marketplace](https://marketplace.visualstudio.com/items?itemName=qianxunslimg.qoder-vscode-bridge) 看看上架版本。
3. **挑个模型。** 打开 Chat，在模型菜单的 **Qoder** 分组里选一个。选中一段代码，试试这句：

> 这个 `if` 下面写着「理论上不会走到」。帮我写个测试，看看理论靠不靠谱。

**用 SSH / WSL / Dev Container？** 扩展跑在工作区那头，`qodercli` 也得装在那头。远端开不了浏览器？运行 `Qoder: Set Personal Access Token` 配置 PAT。它能替你登录，不能替你装 CLI。

<a id="preview"></a>
## 🖥️ 界面预览

<p align="center">
  <img src="https://raw.githubusercontent.com/qianxunslimg/qoder-vscode-bridge/main/docs/images/qoder-team-chat.png" width="760" alt="VS Code 原生 Chat 模型菜单里的 Qoder 分组与 Sonus Max · 1M" />
  <br/><sub><b>点 Chat 模型菜单</b> · 直接在 Copilot Chat 里选 <code>Sonus · Max · 1M</code> 等 Qoder 模型</sub>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/qianxunslimg/qoder-vscode-bridge/main/docs/images/control-center.png" width="760" alt="Qoder 控制中心：本地登录和 PAT、组织配额、四张模型卡片与折叠的高级设置" />
  <br/><sub><b>点状态栏的 Qoder</b> · 看哪个账号在生效、实时配额与模型调档（演示数据）</sub>
</p>

<a id="features"></a>
## ✨ 好用在哪？

- 🛠️ **「只改一行」怎么动了八个文件？** 在原生 Chat 里看行内 diff、审批工具调用。不满意，还能回到检查点。
- 📸 **「刚才那张图，右上角呢？」** 用视觉模型追问，不用再贴一次。除了本轮图片，还会带上上一轮用户消息里的图片（最多 2 张，合计 4 MiB）。
- 🎚️ **长上下文给谁，推理开多大？** 控制中心按账号列出模型能力。上下文窗口和推理强度默认选最高可用档，想调低就改单张卡片，随时能重置。
- 🧾 **这轮花了多少，团队还剩多少？** 本地会话消耗和组织配额分开算。状态栏通常每 5 分钟刷新，点进去还能看当前生效的是本地登录还是 PAT。

<a id="architecture"></a>
## 🧠 工作原理

```mermaid
flowchart LR
    Chat["VS Code Copilot Chat"] <--> Bridge["Qoder Team Bridge"]
    Bridge <-->|stream-json| CLI["qodercli"]
    CLI <--> Cloud["Qoder Cloud"]
    CLI <-->|"工具调用与结果"| MCP["本机 HTTP MCP"] <--> Bridge
```

每发一条新消息，桥接就启动一个 `qodercli` 进程，流式接回答案。VS Code 提供工具时才按需启动 MCP 服务：比如读文件，VS Code 负责审批和执行，结果回到**同一个 CLI 进程**。读下一个文件不用再启动一次。

**等多久？** 每轮 CLI 冷启动约 **2.5 秒**，看机器。原生工具循环通过 HTTP MCP 串行取回结果，工具链越长，等待越明显。

查模型和配额另走 `qodercli --sdk`，分别调用 `daemon.get_models` 和 `daemon.get_usage_info`，不用发条「你好」来试余额。

## 🔒 安全与隐私

- **工具在本机接力。** MCP 只监听扩展宿主的 `127.0.0.1`，端口由系统分配，每次启动生成随机 Bearer 令牌。
- **模型在云端回答。** CLI 从空临时目录启动，但提示词包含工作区路径。对话、附件和返回给模型的工具结果会发往 Qoder Cloud。
- **PAT 存在 VS Code SecretStorage。** 控制中心遮盖邮箱；桥接诊断记录事件和长度等元数据，不记录令牌、提示词正文、文件内容或路径。

<a id="compare"></a>
## 🧭 怎么选？

| 我想…… | 选哪个？ |
| :--- | :--- |
| 在原生 Copilot Chat 里直接用 Qoder | 就是这个 **Qoder Team Bridge** |
| 给 Agent 单开一个 ACP 面板，看重会话管理 | 对比 [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) 和 [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay) |
| 让 Claude / Codex 当主脑，派 `qodercli` 去改代码、跑测试 | 姊妹项目 [ligong-qoder-mcp（力工）](https://github.com/qianxunslimg/ligong-qoder-mcp)，在隔离的 Git worktree 里干活 |

<a id="reference"></a>
## ⚙️ 设置与排障

<details>
<summary><strong>常见问题 · 128 tools、找不到 CLI、账号不对、模型没更新</strong></summary>

**哪来的 128 tools？** VS Code 提醒的是工具总数。桥接自己只注册了 `qoder_read_file`，只读工作区内的文本文件。先在 Chat 工具栏关掉用不上的工具或 MCP 服务。提示里点名 `qoderBridge.maxNativeTools` 才是桥接裁剪了本次请求，调高它也绕不过宿主上限。

**找不到 `qodercli`？** 在扩展所在环境运行 `qodercli --version` 和 `qodercli status -o json`。查找顺序是 `qoderBridge.cliPath` → `QODER_CLI_PATH` → `PATH`。显式路径填错会停止查找，改对或清空即可。

**终端登的是 A，怎么用的却是 B？** 优先级是已保存的 PAT → 环境变量 `QODER_PERSONAL_ACCESS_TOKEN` → 本地登录。清掉 PAT 还不对？检查扩展宿主的环境变量，移除后重启宿主。

**升级 CLI 后模型没变？** 在控制中心核对 CLI 版本，悬停看路径。执行 `Developer: Reload Window`，再运行 `Qoder: Refresh Model Catalog`。

</details>

<details>
<summary><strong>命令面板 · 搜索 Qoder</strong></summary>

| 命令 | 命令 ID | 用途 |
| :--- | :--- | :--- |
| `Qoder: Open Control Center` | `qoderBridge.openControlCenter` | 看账号、调模型、改高级设置。 |
| `Qoder: Show Usage` | `qoderBridge.showUsage` | 打开同一面板查看用量。 |
| `Qoder: Refresh Model Catalog` | `qoderBridge.refreshModels` | 刷新当前账号的模型目录。 |
| `Qoder: Set Personal Access Token` | `qoderBridge.setPat` | 保存或更换 PAT。 |
| `Qoder: Clear Personal Access Token` | `qoderBridge.clearPat` | 删除已保存的 PAT。 |

</details>

<details>
<summary><strong>全部设置 · qoderBridge.*</strong></summary>

| 设置 | 默认值 | 用途与范围 |
| :--- | :--- | :--- |
| `qoderBridge.cliPath` | `""` | CLI 可执行文件路径；留空时查 `QODER_CLI_PATH`，再查 `PATH`。 |
| `qoderBridge.modelOverrides` | `{}` | 按模型 ID 保存 `contextWindow`、`contextWindowPolicy`、`reasoningEffort`。 |
| `qoderBridge.includePartialMessages` | `true` | 支持时流式显示文本和思考增量。 |
| `qoderBridge.nativeToolLoop` | `true` | 通过本机 MCP 接入 VS Code 工具；关闭后不提供宿主工具。 |
| `qoderBridge.nativeToolResultTimeoutMs` | `300000` | 等待宿主工具结果，`5000`–`1800000` 毫秒。 |
| `qoderBridge.sdkIdleTimeoutMs` | `300000` | CLI 无有效进展的时限，`30000`–`1800000` 毫秒；等待宿主工具时暂停。 |
| `qoderBridge.debugLogging` | `true` | 在「输出 → Qoder Bridge」记录诊断元数据。 |
| `qoderBridge.maxNativeTools` | `128` | 每次请求的工具上限，`8`–`128`，优先保留终端和核心编码工具。 |
| `qoderBridge.maxInlineReferenceChars` | `24000` | 选区或粘贴文本的内联上限，`0`–`100000` 字符。 |

</details>

<details>
<summary><strong>开发与打包 · 从源码生成通用 VSIX</strong></summary>

跟 CI 一样，用 Node.js 22 和 npm。测试用模拟的 `qodercli` 和真实的回环 HTTP 连接。

```sh
npm ci
npm run check
npm test
npm run package
```

</details>

---

[MIT](https://github.com/qianxunslimg/qoder-vscode-bridge/blob/main/LICENSE) · 社区独立维护的非官方扩展，与 Qoder 团队无隶属关系。
