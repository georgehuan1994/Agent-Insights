<h1 align="center">Agent Insights</h1>

<p align="center">
  复盘 AI Agent 的执行过程，发现意外行为 · Review agent runs for unexpected behavior
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@agent-insights/cli"><img alt="npm 最新版本 / Latest npm release" src="https://img.shields.io/npm/v/@agent-insights/cli/latest?label=npm&amp;logo=npm&amp;logoColor=white&amp;color=cb3837"></a>
  <a href="https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml"><img alt="构建、测试与发布状态 / Build, test and release status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/release.yml?branch=main&amp;label=release&amp;logo=githubactions&amp;logoColor=white"></a>
  <a href="https://georgehuan1994.github.io/Agent-Insights/"><img alt="GitHub Pages 部署状态 / GitHub Pages deployment status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/pages.yml?branch=main&amp;event=push&amp;label=GitHub%20Pages&amp;logo=github&amp;logoColor=white"></a>
  <a href="https://nodejs.org/zh-cn/download"><img alt="Node.js 版本要求 / Required Node.js version" src="https://img.shields.io/node/v/@agent-insights/cli?logo=nodedotjs&amp;logoColor=white&amp;label=Node.js&amp;color=43853d"></a>
  <a href="LICENSE"><img alt="MIT 许可证 / MIT license" src="https://img.shields.io/npm/l/@agent-insights/cli?color=2563eb"></a>
</p>

<p align="center">
  <a href="https://georgehuan1994.github.io/Agent-Insights/?lang=zh-CN">官方网站 Official website</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/?lang=zh-CN">在线演示 Demo</a> ·
  <a href="#快速开始">快速开始 Quick start</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/docs/?lang=zh-CN">用户指南 User guide</a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

Agent Insights 在本机将 **Codex、Claude Code、GitHub Copilot 和 Universe Editor** 的会话日志整理成可搜索的时间轴，串联对话、工具调用、子代理活动和文件改动。

[![回放一次模拟的 TAA 拖影排查，从读取文件、测试失败和上下文压缩，到修改一行着色器代码并通过复测。](screenshots/timeline.zh-CN.gif)](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-read&lang=zh-CN)

<p align="center">
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-read&amp;lang=zh-CN"><strong>打开这段时间轴</strong></a> ·
  <a href="#复盘一次任务">查看完整工作台截图</a>
</p>

<a name="快速开始"></a>

## 快速开始

<a name="体验演示会话"></a>

### 在线演示

[打开在线演示](https://georgehuan1994.github.io/Agent-Insights/demo/?lang=zh-CN)，无需安装即可浏览 **12 段合成的游戏开发会话**。演示基于 `main` 分支，不读取你的日志。

时间轴默认聚焦 TAA 拖影排查的最后两轮对话。

- [Agent 实际读了多少行？](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-read&lang=zh-CN) 它请求读取 `TAAHistory.hlsli` 的前 80 行，工具只返回了 12 行。
- [哪条命令输出了 `-320`？](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-search&lang=zh-CN) 在搜索框中按 `Enter`，从输出跳回对应的 `python3` 命令。
- [压缩摘要保留了哪些要求？](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-compaction&lang=zh-CN) 对照压缩后保留的两条消息，核对用户允许修改的范围。

点击「返回全局」可回看先前的相机检查和抓帧对比。示例中的 Token 数和耗时均为模拟数据。

<a name="本地安装"></a>

### 本地安装

本地运行需要 [Node.js](https://nodejs.org/zh-cn/download) 22.23.2 或更高版本及 npm，支持 Windows、macOS 和 Linux。

安装 npm 已发布的 CLI 并启动工作台，浏览器默认打开 [http://127.0.0.1:4317](http://127.0.0.1:4317/)。

```powershell
npm install -g @agent-insights/cli
ainsights
```

端口被占用时，运行 `ainsights --port 0` 自动选择可用端口。加上 `--no-open` 可避免自动打开浏览器。

第三方插件使用启动服务的账户权限运行。启用插件或确认更新前，请先[核对来源和授权范围](docs/plugins.md)。

<a name="本地开发"></a>

### 本地开发

准备好 Git、Node.js 22.23.2 或更高版本和 [pnpm](https://pnpm.io/zh/installation)，然后克隆仓库并安装依赖。

```sh
git clone https://github.com/georgehuan1994/Agent-Insights.git
cd Agent-Insights
pnpm install --frozen-lockfile
```

**VS Code 调试**　安装依赖后，用 VS Code 打开仓库根目录，按 `F5` 即可启动调试。VS Code 会自动构建项目、启动服务，并在浏览器中打开工作台。

**终端运行**　在仓库根目录运行 `pnpm dev` 构建并启动工作台。修改源码后，按 `Ctrl+C` 停止服务，再次运行该命令。要用合成数据调试，可运行 `pnpm dev --demo`。

<a name="复盘一次任务"></a>

## 复盘一次任务

Agent 是否只改了坐标换算？选中[压缩后的首次编辑](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-edit&lang=zh-CN)，对照时间轴下方的用户要求和右侧的代码改动。

[![Agent Insights 工作台左侧选中 TAA 拖影排查会话，中间显示时间轴和对话，右侧展示对 TAAHistory.hlsli 的编辑详情。](screenshots/screenshot-001.png)](screenshots/screenshot-001.png)

| 复盘问题 | 查看方法 |
| --- | --- |
| 执行过程与计划有何不同？ | 在「对话」中展开活动组，沿时间轴查看主助手和子代理分别做了什么，哪些步骤并行执行。 |
| 哪些步骤可能多余？ | 在「事件 → 操作清单」中比较重复命令的用途、原文和结果。切到「逐条时序」，沿关联记录核对重试前是否已收到结果。 |
| 读取范围符合要求吗？ | 对照完整路径、请求行数与实际返回范围。点击结果列或时间轴执行条末端的圆点查看回执。 |
| Agent 为什么沿用了旧约定？ | 从具体操作往前查找记忆加载记录、项目指令和会话摘要，与本轮要求对照。 |
| 实际改动与最终回复一致吗？ | 在「文件」中查看代码差异，再核对测试命令和输出，确认哪些改动经过了验证。 |
| 时间主要花在哪里？ | 按住 `Shift` 在时间轴上拖选区间，在「统计」中查看耗时、并行活动和用量。 |

能追溯到哪些细节取决于原始日志。例如，记忆加载记录能说明当时有哪些上下文可用，但无法单独证明 Agent 的决策原因。[复盘三个演示案例](docs/workbench.md#从演示会话看执行顺序) · [追查预期之外的活动](docs/workbench.md#追查预期之外的活动)

<a name="数据来源"></a>

## 数据来源

四个预装插件以只读方式访问服务主机上的会话记录。GitHub Copilot 的 CLI / SDK 和 VS Code 本地聊天可分别配置。

| 来源 | 默认目录 | 环境变量 |
| --- | --- | --- |
| [Codex](docs/codex.md) | `~/.codex` | `CODEX_HOME` |
| [Claude Code](docs/claude-code.md) | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| [GitHub Copilot CLI / SDK](docs/copilot.md) | `~/.copilot` | `COPILOT_HOME` |
| [GitHub Copilot · VS Code 本地聊天](docs/vscode-copilot.md) | `Code/User` | `VSCODE_USER_HOME` |
| [Universe Editor](docs/ued.md) | `Universe Editor` | `UED_HOME` |

最后两项相对于系统配置目录。Windows 使用 `%APPDATA%`，macOS 使用 `~/Library/Application Support`，Linux 使用 `$XDG_CONFIG_HOME`，未设置时默认为 `~/.config`。

工作台将设置、插件和应用版本保存在 `~/.agent-insights`。用 `AGENT_INSIGHTS_HOME` 更改此路径不会影响上表中的会话目录。

<a name="个人部署与维护"></a>

## 个人部署与维护

运行 `ainsights serve` 启动个人服务器。默认只监听 `127.0.0.1`，不打开浏览器。

> **工作台无需登录。** 访问者可以查看会话、安装插件，并以服务账户的权限运行插件代码。请勿将端口直接暴露到公网。远程访问前请按照[个人部署指南](docs/deployment.md)限制访问范围。

- **插件**　在「插件 → 管理插件与更新」或用 `ainsights plugin list` 查看已安装的插件。支持从官方市场、npm 或本地安装包安装，CLI 还支持目录安装。第三方插件需逐版本确认。[插件安装与授权](docs/plugins.md)
- **更新**　默认定期检查更新，安装前需手动确认。用 `ainsights update status` 查看应用与启动器版本，用 `ainsights settings check off` 关闭后台检查。[更新日志](CHANGELOG.md) · [升级与恢复](docs/deployment.md#升级与恢复)
- **语言**　工作台和 CLI 内置简体中文与英语，支持扩展语言包。切换语言会保留原始对话、命令和日志。[语言与本地化](docs/localization.md)

<a name="开发与贡献"></a>

## 开发与贡献

欢迎提交 PR 修复问题、改进功能或完善文档。提交前请阅读[贡献指南](CONTRIBUTING.md)。

在仓库根目录构建 CLI，检查示例插件和日语预览包。附加目录 `archive` 包含两个交错请求、内联失败和分段回执。

```sh
pnpm build
node dist/cli.mjs plugin check ./examples/my-agent --bind archive=./examples/my-agent/archive
node dist/cli.mjs language check market/ja.json
node dist/cli.mjs plugin dev ./examples/my-agent --bind archive=./examples/my-agent/archive --port 0
```

- [架构设计](docs/architecture/README.md) · [发布流程](docs/release.md)
- [插件开发指南](docs/architecture/plugin-development.md) · [插件 SDK](packages/sdk/README.md) · [测试工具](packages/testing/README.md) · [本地化](docs/localization.md)

<a name="许可证"></a>

## 许可证

Agent Insights 采用 [MIT 许可证](LICENSE)。随附的第三方组件和图标保留各自的许可证与版权声明。
