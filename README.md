<h1 align="center">Agent Insights</h1>

<p align="center">
  复盘 AI Agent 的执行过程，发现意外行为 · Review agent runs for unexpected behavior
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@agent-insights/cli"><img alt="npm 最新版本 / Latest npm release" src="https://img.shields.io/npm/v/@agent-insights/cli/latest?label=npm&amp;logo=npm&amp;logoColor=white&amp;color=cb3837"></a>
  <a href="https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml"><img alt="构建、测试与发布状态 / Build, test and release status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/release.yml?event=push&amp;label=release&amp;logo=githubactions&amp;logoColor=white"></a>
  <a href="https://georgehuan1994.github.io/Agent-Insights/"><img alt="GitHub Pages 部署状态 / GitHub Pages deployment status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/pages.yml?branch=main&amp;event=push&amp;label=GitHub%20Pages&amp;logo=github&amp;logoColor=white"></a>
  <a href="https://nodejs.org/zh-cn/download"><img alt="Node.js 版本要求 / Required Node.js version" src="https://img.shields.io/node/v/@agent-insights/cli?logo=nodedotjs&amp;logoColor=white&amp;label=Node.js&amp;color=43853d"></a>
  <a href="LICENSE"><img alt="MIT 许可证 / MIT license" src="https://img.shields.io/npm/l/@agent-insights/cli?color=2563eb"></a>
</p>

<p align="center">
  <a href="https://georgehuan1994.github.io/Agent-Insights/?lang=en">官方网站 Official website</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/?lang=en">在线演示 Demo</a> ·
  <a href="#快速开始">快速开始 Quick start</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/docs/?lang=en">用户指南 User guide</a>
</p>

Agent Insights 在本机将 **Codex、Claude Code、GitHub Copilot 和 Universe Editor** 的会话日志整理成可搜索的时间轴，串联对话、工具调用、子代理活动和文件改动。<br>
Agent Insights turns local session logs from **Codex, Claude Code, GitHub Copilot, and Universe Editor** into a searchable timeline of conversations, tool calls, subagent activity, and file changes.

只改了两行代码，Agent 为什么搜遍了整个项目？它读过任务范围外的文件吗？哪些指令或记忆可能影响了它的选择？<br>
Why did the agent search the entire project for a two-line change? Did it read files outside the task’s scope? Which instructions or memories might have influenced its choices?

![置顶的 TAA 会话中，对话展开了助手的搜索和文件读取，时间轴标出工具返回时刻，右侧显示着色器源码。The pinned TAA conversation shows the assistant’s search and file read. Dots mark responses on the timeline, and the inspector shows the shader code.](screenshots/screenshot-001.png)

<a name="快速开始"></a>

## 快速开始 · Quick start

<a name="体验演示会话"></a>

### 在线演示 · Live demo

[打开在线演示](https://georgehuan1994.github.io/Agent-Insights/demo/?lang=zh-CN)，无需安装即可浏览 **12 段合成的游戏开发会话**。演示基于 `main` 分支，不读取你的日志。<br>
[Open the live demo](https://georgehuan1994.github.io/Agent-Insights/demo/?lang=en) to explore **12 simulated game development sessions**. The demo previews the `main` branch, requires no installation, and never reads your logs.

演示默认打开 TAA 拖影会话。在「对话」里，助手请求读取 `TAAHistory.hlsli` 的前 80 行，工具实际返回了 12 行。打开「文件」，对照时间轴确认助手是否等到用户授权后才修改着色器。<br>
The demo opens the TAA ghosting session in **Conversation**. The assistant asked for the first 80 lines of `TAAHistory.hlsli` and received 12. Open **Files** and check the timeline. Did the assistant wait for approval before editing the shader?

<a name="try-locally"></a>
<a name="在本机试用-npm-正式版"></a>
<a name="查看自己的会话"></a>
<a name="本地安装"></a>

### 本地安装 · Local installation

本地运行需要 [Node.js](https://nodejs.org/zh-cn/download) 22.23.2 或更高版本及 npm，支持 Windows、macOS 和 Linux。<br>
To run locally on Windows, macOS, or Linux, you’ll need [Node.js](https://nodejs.org/en/download) 22.23.2 or later and npm.

安装 npm 已发布的 CLI 并启动工作台，浏览器默认打开 [http://127.0.0.1:4317](http://127.0.0.1:4317/)。<br>
Install the published CLI from npm and start the workbench. It opens [http://127.0.0.1:4317](http://127.0.0.1:4317/) in your browser by default.

```powershell
npm install -g @agent-insights/cli
ainsights
```

端口被占用时，运行 `ainsights --port 0` 自动选择可用端口。加上 `--no-open` 可避免自动打开浏览器。<br>
If the port is busy, run `ainsights --port 0` to pick a free one. Add `--no-open` to keep the browser from opening automatically.

要验证当前分支的 V3 版本，请按下方「本地开发」从源码运行。V3 只加载 API 2 插件。旧版第三方插件需要作者迁移后重新安装或更新，新制品须重新确认。<br>
To try V3 on this branch, follow **Local development** below. V3 loads only API 2 plugins. Authors must migrate older third-party plugins. Review and approve each new build after installing or updating it.

<a name="本地开发"></a>

### 本地开发 · Local development

准备好 Git、Node.js 22.23.2 或更高版本和 [pnpm](https://pnpm.io/zh/installation)，然后克隆仓库并安装依赖。<br>
With Git, Node.js 22.23.2 or later, and [pnpm](https://pnpm.io/installation) installed, clone the repository and install dependencies.

```sh
git clone https://github.com/georgehuan1994/Agent-Insights.git
cd Agent-Insights
pnpm install --frozen-lockfile
```

**VS Code 调试**　安装依赖后，用 VS Code 打开仓库根目录，按 `F5` 即可启动调试。VS Code 会自动构建项目、启动服务，并在浏览器中打开工作台。<br>
**Debug in VS Code**　After installing dependencies, open the repository root in VS Code and press `F5` to start debugging. VS Code builds the project, starts the server, and opens the workbench in your browser.

**终端运行**　在仓库根目录运行 `pnpm dev` 构建并启动工作台。修改源码后，按 `Ctrl+C` 停止服务，再次运行该命令。要用合成数据调试，可运行 `pnpm dev --demo`。<br>
**Run in a terminal**　Run `pnpm dev` from the repository root to build and start the workbench. After editing the source, press `Ctrl+C` to stop the server and rerun the command. To debug with sample data, run `pnpm dev --demo`.

<a name="复盘一次任务"></a>

## 复盘一次任务 · Review a task

| 复盘问题<br>What to check | 查看方法<br>Where to look |
| --- | --- |
| 执行过程与计划有何不同？<br>Did the agent follow the plan? | 在「对话」中展开活动组，沿时间轴查看主助手和子代理分别做了什么，哪些步骤并行执行。<br>Expand activity groups in **Conversation**. Use the timeline to see what each agent did and when they worked in parallel. |
| 哪些步骤可能多余？<br>Which steps might have been unnecessary? | 在「事件 → 操作清单」中比较重复命令的用途、原文和结果。切到「逐条时序」，沿关联记录核对重试前是否已收到结果。<br>Compare repeated commands and their results in **Events → Operations**. In **Sequence**, follow linked records to see whether the first result arrived before the retry. |
| 读取范围符合要求吗？<br>Did reads stay within scope? | 对照完整路径、请求行数与实际返回范围。点击结果列或时间轴执行条末端的圆点查看回执。<br>Compare the full path and requested line count with the range returned. Click the result or the dot at the end of the timeline bar to inspect the response. |
| Agent 为什么沿用了旧约定？<br>Why did the agent follow an old convention? | 从具体操作往前查找记忆加载记录、项目指令和会话摘要，与本轮要求对照。<br>Look back from the action and compare loaded memories, project instructions, and session summaries with the current request. |
| 实际改动与最终回复一致吗？<br>Does the final reply match the changes? | 在「文件」中查看代码差异，再核对测试命令和输出，确认哪些改动经过了验证。<br>Review the diffs in **Files**, then check the test commands and output to see which changes the tests covered. |
| 时间主要花在哪里？<br>What took the most time? | 按住 `Shift` 在时间轴上拖选区间，在「统计」中查看耗时、并行活动和用量。<br>Hold `Shift` and drag across the timeline to select a range. Open **Statistics** to see durations, overlapping activities, and usage. |

能追溯到哪些细节取决于原始日志。例如，记忆加载记录能说明当时有哪些上下文可用，但无法单独证明 Agent 的决策原因。[复盘三个演示案例](docs/workbench.md#从演示会话看执行顺序) · [追查预期之外的活动](docs/workbench.md#追查预期之外的活动)<br>
What you can verify depends on the logs. A memory load shows what context was available, but it cannot explain a decision on its own. [Walk through three examples](https://georgehuan1994.github.io/Agent-Insights/docs/?lang=en#examples) · [Investigate unexpected activity](https://georgehuan1994.github.io/Agent-Insights/docs/?lang=en#unexpected-activity)

<a name="数据来源"></a>

## 数据来源 · Session sources

四个预装插件以只读方式访问服务主机上的会话记录。GitHub Copilot 的 CLI / SDK 和 VS Code 本地聊天可分别配置。<br>
The four bundled plugins read session logs on the server host without modifying them. You can configure GitHub Copilot CLI / SDK and local VS Code chat separately.

| 来源 · Source | 默认目录 · Default directory | 环境变量 · Environment variable |
| --- | --- | --- |
| [Codex](docs/codex.md) | `~/.codex` | `CODEX_HOME` |
| [Claude Code](docs/claude-code.md) | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| [GitHub Copilot CLI / SDK](docs/copilot.md) | `~/.copilot` | `COPILOT_HOME` |
| [GitHub Copilot · VS Code 本地聊天 / Local VS Code chat](docs/vscode-copilot.md) | `Code/User` | `VSCODE_USER_HOME` |
| [Universe Editor](docs/ued.md) | `Universe Editor` | `UED_HOME` |

最后两项相对于系统配置目录。Windows 使用 `%APPDATA%`，macOS 使用 `~/Library/Application Support`，Linux 使用 `$XDG_CONFIG_HOME`，未设置时默认为 `~/.config`。<br>
The last two paths are relative to the system configuration directory. Windows uses `%APPDATA%`, macOS uses `~/Library/Application Support`, and Linux uses `$XDG_CONFIG_HOME` or `~/.config` if unset.

工作台将设置、插件和应用版本保存在 `~/.agent-insights`。用 `AGENT_INSIGHTS_HOME` 更改此路径不会影响上表中的会话目录。<br>
The workbench stores settings, plugins, and app versions in `~/.agent-insights`. Set `AGENT_INSIGHTS_HOME` to change this location without affecting the session directories above.

<a name="个人部署与维护"></a>

## 个人部署与维护 · Self-hosting and maintenance

运行 `ainsights serve` 启动个人服务器。默认只监听 `127.0.0.1`，不打开浏览器。<br>
Run `ainsights serve` to start a personal server. By default, it listens only on `127.0.0.1` and does not open a browser.

> **工作台无需登录。** 访问者可以查看会话、安装插件，并以服务账户的权限运行插件代码。请勿将端口直接暴露到公网。远程访问前请按照[个人部署指南](docs/deployment.md)限制访问范围。<br>
> **The workbench requires no login.** Anyone with access can view sessions, install plugins, and run plugin code with the server account’s permissions. Keep the port off the public internet. Follow the [self-hosting guide](docs/deployment.md) to restrict access before connecting remotely.

- **插件**　在「插件 → 管理插件与更新」或用 `ainsights plugin list` 查看已安装的插件。支持从官方市场、npm 或本地安装包安装，CLI 还支持目录安装。第三方插件需逐版本确认。[插件安装与授权](docs/plugins.md)<br>
  **Plugins**　Open **Plugins → Manage plugins & updates** or run `ainsights plugin list` to see installed plugins. Install from the official marketplace, npm, a local package, or a directory (CLI only). Each third-party version requires approval. [Plugin installation and approval](docs/plugins.md)
- **更新**　默认定期检查更新，安装前需手动确认。用 `ainsights update status` 查看应用与启动器版本，用 `ainsights settings check off` 关闭后台检查。[更新日志](CHANGELOG.md) · [升级与恢复](docs/deployment.md#升级与恢复)<br>
  **Updates**　By default, Agent Insights checks for updates periodically and asks before installing. Run `ainsights update status` to see the app and launcher versions or `ainsights settings check off` to disable background checks. [Changelog](CHANGELOG.md) · [Updates and recovery](docs/deployment.md#升级与恢复)
- **语言**　工作台和 CLI 内置简体中文与英语，支持扩展语言包。切换语言会保留原始对话、命令和日志。[语言与本地化](docs/localization.md)<br>
  **Languages**　The workbench and CLI include Simplified Chinese and English and support additional language packs. Switching languages leaves conversations, commands, and logs unchanged. [Localization](docs/localization.md)

<a name="开发与贡献"></a>

## 开发与贡献 · Development and contributing

欢迎提交 PR 修复问题、改进功能或完善文档。提交前请阅读[贡献指南](CONTRIBUTING.md)。<br>
We welcome pull requests for bug fixes, feature improvements, and documentation updates. Please read the [contributing guide](CONTRIBUTING.md) before opening a PR.

在仓库根目录构建 CLI，检查示例插件和日语预览包。附加目录 `archive` 包含两个交错请求、内联失败和分段回执。<br>
From the repository root, build the CLI and check the sample plugin and Japanese preview pack. The optional `archive` directory contains two interleaved requests, an inline failure, and a multipart response.

```sh
pnpm build
node dist/cli.mjs plugin check ./examples/my-agent --bind archive=./examples/my-agent/archive
node dist/cli.mjs language check market/ja.json
node dist/cli.mjs plugin dev ./examples/my-agent --bind archive=./examples/my-agent/archive --port 0
```

- [V3 架构设计 V3 architecture](docs/architecture/design-v3.md) · [发布流程 Release process](docs/release.md)
- [插件开发指南 Plugin development guide](docs/architecture/plugin-development.md) · [Plugin SDK](packages/sdk/README.md) · [测试工具 Testing tools](packages/testing/README.md) · [本地化 Localization](docs/localization.md)

<a name="许可证"></a>

## License

Agent Insights is distributed under the [MIT license](LICENSE). Bundled third-party components and icons retain their respective licenses and copyright notices.
