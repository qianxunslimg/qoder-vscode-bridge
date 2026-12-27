# Qoder VS Code Bridge

把 Qoder Team / 企业（business）账号接入 VS Code 原生 Chat 的非官方伴侣扩展。安装后，在模型选择器中选一个 Qoder 模型即可开始对话。

[English](README.en.md) · [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases)

> 本项目是社区维护的独立扩展，不是 Qoder 官方产品，也不代表 Qoder 团队。国际版 Qoder Team 目前没有官方 VS Code 原生 Chat 插件，本扩展用于填补这一空缺。

## 项目状态与替代方案

本扩展仍可使用，也欢迎 fork 和 PR；目前转为低频维护模式。下面如实说明原因和可尝试的替代方案：

- **为什么减少高频迭代**：本扩展需要在 Qoder Agent SDK 的内部循环和 VS Code Language Model Provider API 之间维护双层桥接。这种集成比较脆弱：历史消息和工具语义会被扁平化，宿主工具数量存在上限，而且扩展还要附带约 78MB 的单平台 worker runtime。继续堆叠功能的维护成本已经高于收益。
- **如果你需要 VS Code 原生 Chat**：若你特别依赖 VS Code 原生 Copilot Chat 的模型选择器、原生粘贴图片、checkpoints 或 inline edit，本扩展仍然不可替代。
- **ACP Client 替代方案**：如果更希望接近原生 Qoder CLI Agent 循环，可以对比尝试 ACP 客户端：
  - [formulahendry/vscode-acp](https://github.com/formulahendry/vscode-acp) · [Marketplace: ACP Client](https://marketplace.visualstudio.com/items?itemName=formulahendry.acp-client)（预置 Qoder CLI；实测 `0.2.0` 暂不支持图片附件）
  - [solutionsunity/acp-patchbay](https://github.com/solutionsunity/acp-patchbay)（功能更全，支持图片附件、Diff 预览与内置编辑器 MCP，需手动添加自定义 Agent）
  - ACP 客户端仍在演进，实际使用中可能仍有兼容问题或体验毛边；配置示例：
    ```sh
    QODER_PERSONAL_ACCESS_TOKEN='你的PAT' npx --yes @qoder-ai/qodercli@latest --acp
    ```
- **节省主模型额度**：作者另维护了 [ligong-qoder-mcp](https://github.com/qianxunslimg/ligong-qoder-mcp)，通过 Architect 编排并行本地 `qodercli`（以及可插拔的 `codex`）worker 来节省主模型额度。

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

## 定位与相关项目

- **Qoder Team / business 账号**：面向使用 Qoder Team 或企业账号、希望在 VS Code 原生 Chat 中使用 Qoder 模型的用户；不包含账号开通、令牌申请或企业代理服务。
- **独立 Qoder IDE**：官方独立 IDE 是完整客户端；本扩展不提供 IDE，也不替代官方客户端。能直接使用独立 IDE 或官方客户端时，优先使用官方产品。
- **JetBrains 插件**：官方 JetBrains 插件面向 JetBrains IDE；本扩展只集成 VS Code 的 Language Model Chat Provider 和原生工具循环。
- **`qoder --acp` + ACP Client**：这是通过 Agent Client Protocol 把 Qoder CLI/ACP 接入编辑器的通用路径，通常需要额外的 ACP 扩展和 CLI 配置；本扩展使用 Qoder Agent SDK 直接注册 VS Code Chat Provider，不需要手动启动 CLI 或安装 ACP 扩展。更偏好原生 Qoder CLI Agent 循环时可优先尝试上文的 ACP Client。

## 安装

需要 VS Code `1.106.0` 或更高版本。从源码构建/打包需要 Node.js 22 或更高版本及 npm（打包工具链依赖 Node 22 的 `require(esm)` 支持）；仅安装 `.vsix` 使用不需要单独安装 Node.js。

1. 从 [Releases](https://github.com/qianxunslimg/qoder-vscode-bridge/releases) 下载 `.vsix`。
2. 在 VS Code 执行 `Extensions: Install from VSIX...` 并选择文件。
3. 执行 `Developer: Reload Window`。

### 平台与 VSIX 打包

Qoder Agent SDK 内置的 worker runtime（`node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/runtime-info.json`）是平台相关的；当前依赖包在 Linux 环境下提供 `linux-x64` 运行时，具体以本机 `runtime-info.json` 的 `target` 为准。打包脚本会读取该元数据：

- `npm run package` 默认生成文件名不带平台后缀的 VSIX，但内置 worker 仍与安装依赖时的宿主平台一致；直接安装到其他平台可能无法启动。
- 需要显式声明平台时，使用 `npm run package -- --target linux-x64` 或 `VSIX_TARGET=linux-x64 npm run package`。显式目标必须与内置 worker runtime 的 `target` 一致，否则打包脚本会直接报错失败，避免把 `linux-x64` 二进制误装进 macOS/Windows/arm64 的 VSIX。
- 面向 macOS、Windows 或 arm64 发布时，请在对应平台（或目标环境）重新执行 `npm install` 后再打包。
- 当前 GitHub Releases 中的 VSIX 在 Linux x64 CI 构建，内置 `linux-x64` worker runtime；macOS、Windows 或 arm64 用户请按目标平台自行构建。

从源码打包：

```sh
npm install
npm run package
```

## 认证与开始使用

当前仅支持 PAT（Personal Access Token）认证：运行 `Qoder: Set Personal Access Token` 将令牌保存到 VS Code SecretStorage；若没有已保存的令牌，也会回退读取 `QODER_PERSONAL_ACCESS_TOKEN` 环境变量（开发脚本与 smoke 测试也使用该变量）。不处理账号密码或 OAuth 登录：

1. 执行 `Qoder: Set Personal Access Token`，令牌会保存到 VS Code SecretStorage。
2. 打开 Chat，在模型选择器中选择 `Qoder` 下的模型。
3. 需要更新模型列表时执行 `Qoder: Refresh Model Catalog`。
4. 执行 `Qoder: Open Control Center` 查看用量和模型能力。

不需要输入 `@qoder`。清除令牌可执行 `Qoder: Clear Personal Access Token`。

## 支持的能力

- 使用 VS Code 原生 Chat 和模型选择器。
- 从账号目录加载可用模型，并按模型保存上下文窗口和 reasoning effort。
- 传递文件、文件内选区、粘贴文本和图片引用。
- 使用 VS Code 提供的 Bash、Read、Edit 等宿主工具，并把结果返回同一个会话。
- 查看账号用量、方案和服务端返回的到期信息。
- 状态栏显示已用 / 总量，点击可打开控制中心。

## 控制中心与宿主工具

运行参数可在 VS Code 的 Qoder Bridge 设置中调整；模型卡片里的上下文窗口和推理强度按模型 ID 保存，切换项目或会话不会重置。

宿主工具的审批由 VS Code Chat 控制，扩展不提供第二套权限设置。Chat 未提供宿主工具时，请求仅能进行文本对话；不会调用 SDK 内置工具。

### 工具上限与警告

- 每次请求可用的宿主工具由 VS Code Language Model API（`vscode.lm` / Chat）传入；扩展不会绕过 VS Code 的宿主限制，也不会调用 SDK 内置工具。
- 扩展按 `qoderBridge.maxNativeTools`（默认 `91`，范围 `8`–`128`）裁剪工具列表，并优先保留 `run_in_terminal`、`get_terminal_output` 以及核心编码工具。当 VS Code LM API 传入的宿主工具数超过上限时，扩展会在该上限首次触发时显示一次 VS Code 警告（提示宿主工具总数、上限和实际暴露数量），并记录 `native_tools_truncated` 调试日志；同一上限不会反复弹窗。可在“输出 → Qoder Bridge”确认会话实际工具数量。
- 宿主工具等待结果超过 `qoderBridge.nativeToolResultTimeoutMs` 时会显示 VS Code 警告提示，但不会自动终止仍在运行的工具；请先确认工具状态再重试。
- 如果 VS Code 或 Chat 没有提供预期工具，请检查 Chat/Agent 模式和其他扩展是否注册了相应工具；该列表来自宿主 LM API，而不是扩展内部工具集。

## 配置项

可在 VS Code 设置中搜索 `Qoder Bridge`，也可以直接编辑用户设置。

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `qoderBridge.modelOverrides` | `{}` | 按模型保存上下文窗口和 reasoning effort。 |
| `qoderBridge.maxTurns` | `100` | 单次请求最多执行的 Agent 循环轮数。 |
| `qoderBridge.includePartialMessages` | `true` | 尽可能显示流式文本增量。 |
| `qoderBridge.showActivity` | `true` | 显示工具、任务、重试和完成摘要。 |
| `qoderBridge.nativeToolLoop` | `true` | 使用 VS Code 原生工具循环。 |
| `qoderBridge.nativeToolResultTimeoutMs` | `300000` | 等待宿主工具结果的最长时间（毫秒）。范围 `5000`-`1800000`。 |
| `qoderBridge.sdkIdleTimeoutMs` | `300000` | 等待模型有效进展的超时时长（毫秒）；不限制正在执行的宿主工具。 |
| `qoderBridge.debugLogging` | `true` | 在“输出 → Qoder Bridge”记录链路元数据，不记录 prompt、文件内容或令牌。 |
| `qoderBridge.maxNativeTools` | `91` | 单次请求暴露的宿主工具上限；超出部分裁剪并在首次触发时警告一次，优先保留终端与核心工具。范围 `8`-`128`。 |
| `qoderBridge.maxInlineReferenceChars` | `24000` | 选区或粘贴文本直接放入 prompt 的字符上限。 |

## 文件和图片

- 选区和粘贴文本会作为有界上下文发送。
- 完整文件通常由 VS Code 的 `read_file` 工具按需读取。
- 图片需要选择账号目录中标记为“视觉”的模型。
- `qoder_read_file` 只是回退工具，只能读取当前工作区内的 UTF-8 文件。

## 常见问题

- **模型目录为空**：先配置 PAT，再执行 `Qoder: Refresh Model Catalog`。
- **图片或引用没有生效**：图片需要视觉模型；完整文件依赖 VS Code 的 `read_file` 工具，工作区外路径不能由回退工具读取。
- **工具被裁剪或缺失**：宿主工具来自 VS Code LM API，超过 `qoderBridge.maxNativeTools` 时会触发一次警告并被裁剪；可调高上限或检查 Chat/其他扩展是否提供工具。
- **长任务超时**：宿主工具执行慢可提高 `qoderBridge.nativeToolResultTimeoutMs`；模型长时间无消息可调整 `qoderBridge.sdkIdleTimeoutMs`。打开调试日志可查看等待边界。
- **`session expired`**：先等待或取消仍在运行的宿主工具，再使用 Chat 的重试操作。
- **VSIX 如何跨平台使用**：见“平台与 VSIX 打包”，在目标平台重新安装依赖并使用匹配的 `--target` / `VSIX_TARGET` 打包。

## 开发

需要 Node.js 22 或更高版本（`require(esm)`）。

```sh
npm install
npm test
npm run package
```

按 `F5` 可启动 Extension Development Host。真实账号 smoke 测试从环境变量读取 PAT，例如：

```sh
QODER_PERSONAL_ACCESS_TOKEN='你的PAT' npm run catalog:smoke
```

## 许可证

MIT
