# GitHub Copilot 会话解析

## 找到会话

会话目录中的「GitHub Copilot」同时包含 SDK 会话和 [VS Code 本地聊天](vscode-copilot.md)。VS Code 的 [Copilot 运行时](https://code.visualstudio.com/docs/agents/run/agent-harnesses)与 Copilot CLI 可以续用同一份 SDK 会话。用 CLI 启动，再从 VS Code 接着执行，目录中仍只有一个条目。

默认读取 [GitHub Copilot 配置目录](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference#session-state)中的事件文件。以合成会话为例，文件位于下列位置。

```text
~/.copilot/
└── session-state/
    └── 123e4567-e89b-42d3-a456-426614174000/
        └── events.jsonl
```

使用自定义位置时，将 `COPILOT_HOME` 设为包含 `session-state` 的目录。例如，在 PowerShell 中运行以下命令。

```powershell
$env:COPILOT_HOME = 'D:\demo\.copilot'
pnpm dev
```

[VS Code 的 Agent Host](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/platform/agentHost/node/copilot/copilotAgent.ts#L5773-L5781) 按 SDK 会话 ID 查找文件。工作台窗口显示的标识可能不同。排查目录中缺少的会话时，先确认运行 Agent Host 的环境，再核对该环境下的文件。本机无法直接读取远程宿主、容器或云端未同步的日志。

只有 `workspace.yaml`、数据库索引或空目录的会话没有可供回放的正文。已有原始文件不会被修改。

## VS Code 本地聊天

如果 VS Code 界面显示「本地」，可在会话目录按客户端「VS Code」和 Agent「GitHub Copilot」筛选。插件还会在 VS Code 的用户目录下独立查找以下文件。Windows 默认目录为 `%APPDATA%\Code\User`，其他安装位置可通过 `VSCODE_USER_HOME` 指定到 `User` 这一层。

- 项目聊天保存在 `workspaceStorage/<工作区>/chatSessions/`，空窗口聊天保存在 `globalStorage/emptyWindowChatSessions/`。同名的 `.jsonl` 和 `.json` 并存时，优先打开操作日志。
- 目录使用同一窗口 `state.vscdb` 中的标题和最近消息时间。索引不可用时，插件从文件前缀提取自定义标题或首条用户提问。未提交的草稿、外部会话占位和单独的编辑状态不会成为聊天入口。
- 打开时重新核对会话标识，按保存顺序还原请求和响应，关联同一窗口的 `chatEditingSessions/<会话 ID>/state.json`。工具卡片反映工作台保存的展示状态。模型提议与卡片分开保留，可在「证据」查看原始位置。

## 核对 SDK 身份与执行顺序

发现阶段只读取 SDK 日志前 128 KiB，用其中的会话标题或首条用户提问作为预览。首条非空记录必须为 `session.start`，且 `data.sessionId` 要与目录名一致。核验失败的文件显示原因并禁用打开操作。选中会话时会重新检查身份，避免在刷新前后混入其他会话的内容。

[SDK 事件定义](https://github.com/github/copilot-sdk/blob/main/nodejs/src/generated/session-events.ts)和 [VS Code 写入 SDK 日志的实现](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/platform/agentHost/node/copilot/buildSessionEvents.ts#L58-L75)区分了日志顺序、轮次、工具调用和代理身份。外层 `parentId` 指向日志前驱。直接把它用作树的父级会把并行命令串在一起。

| SDK 记录 | 工作台如何展示 |
| --- | --- |
| `user.message`、`assistant.message` | 提问和回复使用可见正文。运行中插入的 `delivery: "steering"` 补充指令留在当前轮次 |
| `assistant.turn_start`、`assistant.turn_end` | 在同一执行者内按当前轮次配对。即使下一轮复用 `turnId: "0"`，也有单独的活动 |
| `tool.execution_start`、`tool.execution_complete` | 按执行者和 `toolCallId` 关联，保留两端证据。工具提议不重复计作执行。命令非零退出标记为失败 |
| `permission.requested`、`permission.completed` | 按 `requestId` 还原决定，区分批准、拒绝、取消和未知 |
| `subagent.started`、`subagent.completed`、`subagent.failed` | 以派发调用标识配对。启动数据中的 `data.parentId` 可指明上级代理 |
| `assistant.usage`、`assistant.message.outputTokens` | 分开显示模型用量与回放上下文输出，避免将两种口径混加 |
| `session.resume` | 其他客户端加入活动会话时保留未完成的调用。冷恢复遇到缺失的完成事件时标记结果未知 |

## 从失败命令回到证据

假设第 5 行启动了测试，第 6 行启动了文件读取，第 7 行读取结束，第 8 行测试失败。选中测试命令时，「证据」可以在第 5 行和第 8 行之间切换。界面优先展示工具的 `result.detailedContent`，缺少时回退到 `result.content`。缺少唯一开始记录的完成事件单独列出，不推算耗时。

证据保留相对路径、物理行号和字节偏移。界面中的字段投影排除了内部推理、系统指令及附件，直接打开本机文件仍可看到未遮盖的原文。文件视图只根据完成记录的 `fileEdits` 列出已报告的改动。仅有路径和操作类型时，无法还原前后全文。
