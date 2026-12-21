# Agent Insights

在本机回看一次 Agent 任务。从用户提问和助手回复读起，展开两条消息之间的操作，查看命令、执行结果和原始记录，再对照文件变化与重试结果。

![Agent Insights 工作台中的会话列表、执行时间轴和失败命令详情](screenshots/screenshot-001.png)

## 启动

使用 Node.js 22.23.2 或更高版本和 pnpm。在源码仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

浏览器会自动打开 [本机工作台](http://127.0.0.1:4317/)。使用 `pnpm dev --demo` 只加载合成样本。已经安装应用包的用户可直接运行 `agent-insights` 或 `agent-insights --demo`。添加 `--no-open` 可关闭自动打开浏览器，`--port 0` 让系统分配端口。按 `Ctrl+C` 退出。

## 阅读长会话

按 `Ctrl+P` 搜索项目或会话标题，点击打开。有主线消息的会话默认进入「对话」，从第一条发言开始，保留助手发出的每条进度消息。没有主线消息时直接进入「事件」。

- 想找某次提问或答复，打开「消息目录」搜索预览。目录默认略过已标明的进度消息，勾选「包含进度」即可找到它们。时间轴用 ◆ 标记用户、● 标记助手，点击重叠的消息可从候选中选择。
- 想知道两条消息之间做了什么，点活动组的摘要展开命令、工具调用和子代理记录。选中活动后，组头会一起高亮，收起后仍可查看当前活动的详情。切到「事件」查看同一项活动的上级和耗时，切回「对话」会展开它所在的执行段。
- 想核对 Codex 收到了哪些上下文，展开提问前的活动组。活动行先列协议原名，再显示中文名称和预览。点选模型基础指令、开发者指令、权限说明或项目约定，可在「详情」中查看和复制当时日志记录的正文。凭据等敏感片段仍会遮盖。
- 想查可用工具，在 `additional_tools` 的「详情」按命名空间展开子工具，查看名称和已知用途。声明数按顶层条目计算，实际调用另有记录。
- 想追踪环境变化，选中 `world_state`，在「详情」对照同一线程内的更新前后值，查看命令会话的增删、运行状态和占用情况。缺少完整快照时，更新前的值标为未知。

## 排查一次失败

1. 点击摘要旁的失败或拒绝提示，直接查看对应活动。也可以用「下一项异常」逐项检查。在右侧「证据」核对原始记录。已安装 VS Code 时可打开未变化的本机文本源文件，原文件包含未经遮盖的内容。
2. 点「设为比较基准」。关闭「仅看异常」后用 `Ctrl+F` 搜索 `type:command status:success`，按 `Enter` 定位复测命令。在「证据」中点「查看比较」核对耗时、状态和输出差异，点「返回证据」继续阅读。
3. 清除筛选，在「文件」核对修改前后的代码。时间轴支持滚轮缩放、拖动平移和 `Shift` 加拖动框选。切换到「统计」查看所选区间的并行执行和用量。「返回全局」只还原视窗，点区间旁的关闭按钮可清除框选。

## 导航与快捷键

点击搜索框下方的 Codex、Claude 或 Copilot 可按产品筛选。点击另一个产品切换筛选，再点已选产品可取消产品限制，搜索词和其他筛选条件保持不变。

桌面端每次打开或刷新工作台都会展开会话列表，切换会话时保留列表和筛选条件。手动收起只对当前页面生效，点击左上角的侧栏按钮或按 `Ctrl+P` 可重新展开。窗口宽度不超过 900 像素时，列表在左侧抽屉中按需打开，成功打开会话后自动收起。

`Ctrl+K` 打开命令面板，`Alt+1` 至 `Alt+4` 依次切换事件、对话、文件、统计。macOS 可用 `⌘` 代替 `Ctrl`。窄屏下用方向键浏览消息和事件，按 `Enter` 打开检查器，按 `Esc` 返回。拖动分隔线调整面板，双击恢复默认尺寸。首次使用默认深色，可在右上角切换主题。

## 数据来源

| 产品 | 默认数据根 | 环境变量 |
| --- | --- | --- |
| [Codex](docs/codex.md) | `~/.codex` | `CODEX_HOME` |
| [Claude Code](docs/claude-code.md) | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| [GitHub Copilot SDK](docs/copilot.md) | `~/.copilot` | `COPILOT_HOME` |
| [GitHub Copilot 本地聊天](docs/vscode-copilot.md) | `Code/User` | `VSCODE_USER_HOME` |
| [Universe Editor](docs/ued.md) | `Universe Editor` | `UED_HOME` |

表中产品名链接到各自的会话解析教材。`Code/User` 和 `Universe Editor` 的默认目录位于 Windows 的 `%APPDATA%`、macOS 的 `~/Library/Application Support` 或 Linux 的 `$XDG_CONFIG_HOME`（默认 `~/.config`）下。

在会话筛选中选择「GitHub Copilot」可查看两种来源。VS Code 和 Copilot CLI 续用同一份 `session-state/<会话 ID>/events.jsonl` 时，目录只列出一次。VS Code 的「本地」聊天从工作区的 `chatSessions` 或空窗口的 `emptyWindowChatSessions` 读取，无需安装 CLI。使用自定义目录时，可分别指定两个数据根。

UED 通过 ACP 使用 Codex 或 Claude Code。已核实由 UED 创建的会话会显示 UED 客户端徽标。选中活动后，可在检查器的「关联」中查看相关宿主记录。

服务只监听本机回环地址。内置插件只读访问本机数据，临时索引在正常退出时清理。记录可能包含私有代码和凭据，请勿公开端口或分享未经检查的证据。第三方插件具有当前账户权限，仅运行受信任的代码。

## 开发

阅读[架构与产品设计](docs/architecture/design-v2.md)、[插件开发教材](docs/architecture/plugin-development.md)和[贡献指南](CONTRIBUTING.md)。
