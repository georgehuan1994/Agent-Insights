# Agent Insights

Agent Insights 是一个在本机查看编程助手会话的工具。选中一次任务，就能沿着时间线查看用户输入、助手回复、工具调用和执行结果，并在旁边核对生成这些条目的原始记录。

## 会话解析教材

四篇教材都从产品和基本概念讲起，配有目录实例、官方类型定义和逐行解析。阅读教材无需安装本项目。

- [Codex 会话数据与解析](docs/codex.md) — 从线程索引找到 Rollout 文件，跟踪一次工具调用，再沿着历史边界还原分叉、回退和子代理活动。
- [Claude Code 会话数据与解析](docs/claude-code.md) — 从项目目录进入主会话，拆解消息和内容块，核对并行工具的返回顺序、子代理与上下文压缩。
- [VS Code Copilot 会话数据与解析](docs/vscode-copilot.md) — 从工作区索引找到本地会话，逐行还原增量记录，核对工具调用、编辑检查点和模型用量。
- [Universe Editor 会话数据与解析](docs/ued.md) — 从工作区和窗口找到会话，沿 ACP 日志追踪工具调用，再对照后端记录和文件差异，区分实际执行与历史回放。

## 启动本地 Web 应用

需要 Node.js 22.23.2 或更高版本和 pnpm。在仓库根目录运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

打开 [http://127.0.0.1:4317/](http://127.0.0.1:4317/)。以后启动只需运行 `pnpm dev`，按 Ctrl+C 停止服务。

在顶栏选择 Codex 或 Claude Code。左侧列表在会话标题下方标明来源，可以按工作目录、标题、ID 或来源搜索，例如 `UED`、`Codex Desktop` 或 `Claude CLI`。

点击时间线条目，在右侧查看原始记录。有关联的 Universe Editor（UED）记录时，可通过「UED 关联」筛选条目，在右侧核对 ACP 消息、权限请求和文件变更批次。新记录写入后，点击更新提示即可重新加载。

点击「查看 UED 诊断」可打开对应记录的完整上下文。也可从侧栏底部进入「UED 诊断」，按启动时间浏览窗口日志，或切换到「宿主会话」查看历史和文件追踪。即使没有原生会话，也可以检查窗口启动和连接过程。

| 数据来源 | 默认位置 | 自定义根目录 |
| --- | --- | --- |
| Codex | `~/.codex/` | `CODEX_HOME` |
| Claude Code | `~/.claude/projects/` | `CLAUDE_CONFIG_DIR`，指向 `projects` 的上级目录 |
| UED | `%APPDATA%\Universe Editor` | `UED_HOME` |

自定义目录需在启动服务前设置。应用只读访问本机记录，服务仅监听回环地址。会话可能包含私有代码、文件路径和凭据，请勿转发服务端口或公开原始记录。

## 用自己的会话对照 JSONL

在回放中搜索 `A:38` 可定位来源文件 A 的第 38 行。Claude Code 的一行记录可以包含多个内容块，`A:38[2]` 进一步指定这一行的第 3 个块。文件代号只在当前回放中有效。

Codex 还支持导出单文件离线回放。在已设置 `CODEX_THREAD_ID` 且能唯一定位文件的终端运行 `pnpm codex:replay`，也可以直接传入目标分支末端的文件路径。

```powershell
pnpm codex:replay "$HOME\.codex\sessions\2026\12\10\rollout-2026-12-10T09-15-00-019b6000-1111-7000-8000-000000000001.jsonl"
```

用浏览器打开命令输出的 `.local/stage-1/<物理文件 ID>/replay.html`。页面内含会话数据，请仅在本机保存。
