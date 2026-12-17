# Agent Insights

在本机排查一次 Agent 任务。沿时间轴找到失败的命令，查看调用参数、执行结果和原始记录，再对照文件变化与重试结果。

## 启动

使用 Node.js 22.23.2 或更高版本和 pnpm。在源码仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

浏览器会自动打开 [本机工作台](http://127.0.0.1:4317/)。使用 `pnpm dev --demo` 只加载合成样本。已经安装应用包的用户可直接运行 `agent-insights` 或 `agent-insights --demo`。添加 `--no-open` 可关闭自动打开浏览器，`--port 0` 让系统分配端口。按 `Ctrl+C` 退出。

## 排查一次失败

1. 用 `Ctrl+P` 找到会话，点击「下一项异常」，在右侧的「证据」中核对原始记录。已安装 VS Code 时，可打开未变化的本机文本源文件。原文件包含未经遮盖的内容。
2. 将失败的活动设为比较基准，用 `Ctrl+F` 搜索 `type:command status:success`，选择复测命令比较两次结果。
3. 清除筛选，切换到「文件」核对修改前后的代码。在时间轴拖选区间，切换到「统计」分析并行执行和用量。`Ctrl+K` 打开命令面板。

## 数据来源

| 产品 | 默认数据根 | 环境变量 |
| --- | --- | --- |
| [Codex](docs/codex.md) | `~/.codex` | `CODEX_HOME` |
| [Claude Code](docs/claude-code.md) | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| [VS Code Copilot](docs/vscode-copilot.md) | `Code/User` | `VSCODE_USER_HOME` |
| [Universe Editor](docs/ued.md) | `Universe Editor` | `UED_HOME` |

表中产品名链接到各自的会话解析教材。后两项默认位于 Windows 的 `%APPDATA%`、macOS 的 `~/Library/Application Support` 或 Linux 的 `$XDG_CONFIG_HOME`（默认 `~/.config`）下。Copilot 解析 VS Code 工作台本地会话和编辑记录，单独标明 CLI、Agent Host 和云端入口。

UED 通过 ACP 使用 Codex 或 Claude Code。原生会话列表标注已核实的创建来源，检查器的「关联」可查看宿主观察，侧栏的「UED 诊断」提供窗口日志、宿主会话和文件追踪。

服务只监听本机回环地址。内置插件只读访问本机数据，临时索引在正常退出时清理。记录可能包含私有代码和凭据，请勿公开端口或分享未经检查的证据。第三方插件具有当前账户权限，仅运行受信任的代码。

## 开发

阅读[架构与产品设计](docs/architecture/design-v2.md)、[插件开发教材](docs/architecture/plugin-development.md)和[贡献指南](CONTRIBUTING.md)。
