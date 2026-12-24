<h1 align="center">Agent Insights</h1>

<p align="center">
  复盘 AI Agent 的执行过程，发现意外行为<br>
  Review agent runs for unexpected behavior
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@agent-insights/cli"><img alt="npm 最新版本 / Latest npm release" src="https://img.shields.io/npm/v/@agent-insights/cli/latest?label=npm&amp;logo=npm&amp;logoColor=white&amp;color=cb3837"></a>
  <a href="https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml"><img alt="构建、测试与发布状态 / Build, test and release status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/release.yml?event=push&amp;label=release&amp;logo=githubactions&amp;logoColor=white"></a>
  <a href="https://georgehuan1994.github.io/Agent-Insights/"><img alt="GitHub Pages 部署状态 / GitHub Pages deployment status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/pages.yml?branch=main&amp;event=push&amp;label=GitHub%20Pages&amp;logo=github&amp;logoColor=white"></a>
  <a href="https://nodejs.org/zh-cn/download"><img alt="Node.js 版本要求 / Required Node.js version" src="https://img.shields.io/node/v/@agent-insights/cli?logo=nodedotjs&amp;logoColor=white&amp;label=Node.js&amp;color=43853d"></a>
  <a href="LICENSE"><img alt="MIT 许可证 / MIT license" src="https://img.shields.io/npm/l/@agent-insights/cli?color=2563eb"></a>
</p>

<p align="center">
  <a href="https://georgehuan1994.github.io/Agent-Insights/?lang=zh-CN">产品主页</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/?lang=zh-CN">在线演示</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/docs/?lang=zh-CN">交互指南</a><br>
  <a href="https://georgehuan1994.github.io/Agent-Insights/?lang=en">Home</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/?lang=en">Demo</a> ·
  <a href="#快速开始">Quick start</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/docs/?lang=en">Interactive guide</a>
</p>

Agent Insights 在本机将 **Codex、Claude Code、GitHub Copilot 和 Universe Editor** 的会话日志整理成可搜索的时间轴，串联对话、工具调用、子代理活动和文件改动。<br>
Agent Insights turns local session logs from **Codex, Claude Code, GitHub Copilot, and Universe Editor** into a searchable timeline of conversations, tool calls, subagent activity, and file changes.

只改了两行代码，Agent 为什么搜遍了整个项目？它读过任务范围外的文件吗？哪些指令或记忆可能影响了它的选择？<br>
Why did the agent search the entire project for a two-line change? Did it read files outside the task’s scope? Which instructions or memories might have influenced its choices?

![工作台左侧列出 12 段游戏开发会话，中间展示活动时间轴，右侧显示着色器读取参数和源码。The workbench shows 12 game development sessions on the left, the activity timeline in the center, and the shader read parameters and source code on the right.](screenshots/screenshot-001.png)

<a name="快速开始"></a>

## 快速开始 · Quick start

<a name="体验演示会话"></a>

### 在线演示 · Live demo

[打开在线演示](https://georgehuan1994.github.io/Agent-Insights/demo/?lang=zh-CN)，无需安装即可浏览 **12 段合成的游戏开发会话**。演示基于 `main` 分支，不读取你的日志。<br>
[Open the live demo](https://georgehuan1994.github.io/Agent-Insights/demo/?lang=en) to explore **12 simulated game development sessions**. The demo previews the `main` branch, requires no installation, and never reads your logs.

在默认的 TAA 拖影案例中，打开「文件」，对照时间轴确认助手是否等到用户授权后才修改着色器。<br>
In the TAA ghosting example that opens first, go to **Files** and check the timeline. Did the assistant wait for approval before editing the shader?

<a name="在本机试用-npm-正式版"></a>

### 本地演示 · Run the demo locally

本地运行需要 [Node.js](https://nodejs.org/zh-cn/download) 22.23.2 或更高版本及 npm，支持 Windows、macOS 和 Linux。<br>
To run locally on Windows, macOS, or Linux, you’ll need [Node.js](https://nodejs.org/en/download) 22.23.2 or later and npm.

```sh
npx @agent-insights/cli@latest --bundled --demo
```

<a name="查看自己的会话"></a>

### 查看自己的会话 · Explore your own sessions

安装 CLI 并启动工作台，浏览器默认打开 [http://127.0.0.1:4317](http://127.0.0.1:4317/)。<br>
Install the CLI and start the workbench. It opens [http://127.0.0.1:4317](http://127.0.0.1:4317/) in your browser by default.

```sh
npm install -g @agent-insights/cli
ainsights
```

按 `Ctrl+P` 搜索项目或会话，按 `Ctrl+K` 打开命令面板。在终端按 `Ctrl+C` 停止服务。<br>
Press `Ctrl+P` to find a project or session and `Ctrl+K` to open the command palette. Press `Ctrl+C` in the terminal to stop the server.

端口被占用时，运行 `ainsights --port 0` 自动选择可用端口。加上 `--no-open` 可避免自动打开浏览器。<br>
If the port is busy, run `ainsights --port 0` to pick a free one. Add `--no-open` to keep the browser from opening automatically.

<a name="复盘一次任务"></a>

## 复盘一次任务 · Review a task

| 复盘问题<br>What to check | 查看方法<br>Where to look |
| --- | --- |
| 执行过程与计划有何不同？<br>Did the agent follow the plan? | 在「对话」中展开活动组，沿时间轴查看主助手和子代理分别做了什么，哪些步骤并行执行。<br>Expand activity groups in **Conversation**. Use the timeline to see what each agent did and when they worked in parallel. |
| 哪些步骤可能多余？<br>Which steps might have been unnecessary? | 在「事件」中找到重复的命令或工具调用，比较参数和结果，看重试是否带来了新信息。<br>Find repeated commands or tool calls in **Events**. Compare inputs and results to see what each retry revealed. |
| 读取范围符合要求吗？<br>Did reads stay within scope? | 核对读取请求中的文件路径、行号和实际返回的内容，看看是否超出用户指定的范围。<br>Check the requested paths, line numbers, and returned content against the scope the user set. |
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

在仓库根目录用 pnpm 安装依赖并启动演示工作台。<br>
From the repository root, use pnpm to install dependencies and start the workbench with demo data.

```sh
pnpm install --frozen-lockfile
pnpm dev --demo
```

- [贡献指南](CONTRIBUTING.md) · [架构与产品设计](docs/architecture/design-v2.md) · [发布流程](docs/release.md)<br>
  [Contributing](CONTRIBUTING.md) · [Architecture and product design](docs/architecture/design-v2.md) · [Release process](docs/release.md)
- [插件开发指南](docs/architecture/plugin-development.md) · [插件 SDK](https://www.npmjs.com/package/@agent-insights/sdk) · [测试工具](https://www.npmjs.com/package/@agent-insights/testing)<br>
  [Plugin development guide](docs/architecture/plugin-development.md) · [Plugin SDK](https://www.npmjs.com/package/@agent-insights/sdk) · [Testing tools](https://www.npmjs.com/package/@agent-insights/testing)

<a name="许可证"></a>

## License

Agent Insights is distributed under the [MIT license](LICENSE). Bundled third-party components and icons retain their respective licenses and copyright notices.
