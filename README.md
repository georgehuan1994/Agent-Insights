<h1 align="center">Agent Insights</h1>

<p align="center">
  复盘 AI Agent 的执行过程，发现意外行为 · Review agent runs for unexpected behavior
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@agent-insights/cli"><img alt="npm 最新版本 / Latest npm release" src="https://img.shields.io/npm/v/@agent-insights/cli/latest?label=npm&amp;logo=npm&amp;logoColor=white&amp;color=cb3837"></a>
  <a href="https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml"><img alt="构建、测试与发布状态 / Build, test and release status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/release.yml?branch=main&amp;label=release&amp;logo=githubactions&amp;logoColor=white"></a>
  <a href="https://georgehuan1994.github.io/Agent-Insights/"><img alt="GitHub Pages 部署状态 / GitHub Pages deployment status" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/pages.yml?branch=main&amp;event=push&amp;label=GitHub%20Pages&amp;logo=github&amp;logoColor=white"></a>
  <a href="https://nodejs.org/en/download"><img alt="Node.js 版本要求 / Required Node.js version" src="https://img.shields.io/node/v/@agent-insights/cli?logo=nodedotjs&amp;logoColor=white&amp;label=Node.js&amp;color=43853d"></a>
  <a href="LICENSE"><img alt="MIT 许可证 / MIT license" src="https://img.shields.io/npm/l/@agent-insights/cli?color=2563eb"></a>
</p>

<p align="center">
  <a href="https://georgehuan1994.github.io/Agent-Insights/?lang=en">官方网站 Official website</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/?lang=en">在线演示 Demo</a> ·
  <a href="#快速开始">快速开始 Quick start</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/docs/?lang=en">用户指南 User guide</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

Agent Insights turns local session logs from **Codex, Claude Code, GitHub Copilot, and Universe Editor** into a searchable timeline of conversations, tool calls, subagent activity, and file changes.

[![Replay a simulated TAA investigation. The agent reads the shader, runs a failing test, then fixes one line after context compaction and passes the same test.](screenshots/timeline.en.gif)](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-read&lang=en)

<p align="center">
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-read&amp;lang=en"><strong>Explore this timeline</strong></a> ·
  <a href="#复盘一次任务">Full workbench screenshot</a>
</p>

<a name="快速开始"></a>

## Quick start

<a name="体验演示会话"></a>

### Live demo

[Open the live demo](https://georgehuan1994.github.io/Agent-Insights/demo/?lang=en) to explore **12 simulated game development sessions**. The demo previews the `main` branch, requires no installation, and never reads your logs.

The timeline opens on the last two turns of a TAA ghosting investigation.

- [How many lines did the agent read?](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-read&lang=en) It requested 80 lines of `TAAHistory.hlsli`. The tool returned 12.
- [Which command printed `-320`?](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-search&lang=en) Press `Enter` in the search box to jump from the output to the `python3` command.
- [Did the compaction summary preserve the user’s limits?](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-compaction&lang=en) Compare it with the two retained messages.

Choose **Reset view** to see earlier captures and camera checks. Token counts and timings are simulated.

<a name="本地安装"></a>

### Local installation

To run locally on Windows, macOS, or Linux, you’ll need [Node.js](https://nodejs.org/en/download) 22.23.2 or later and npm.

Install the published CLI from npm and start the workbench. It opens [http://127.0.0.1:4317](http://127.0.0.1:4317/) in your browser by default.

```powershell
npm install -g @agent-insights/cli
ainsights
```

If the port is busy, run `ainsights --port 0` to pick a free one. Add `--no-open` to keep the browser from opening automatically.

Third-party plugins run with your account’s permissions. [Review the source and permissions](docs/plugins.md) before enabling a plugin or confirming an update.

<a name="本地开发"></a>

### Local development

With Git, Node.js 22.23.2 or later, and [pnpm](https://pnpm.io/installation) installed, clone the repository and install dependencies.

```sh
git clone https://github.com/georgehuan1994/Agent-Insights.git
cd Agent-Insights
pnpm install --frozen-lockfile
```

**Debug in VS Code** After installing dependencies, open the repository root in VS Code and press `F5` to start debugging. VS Code builds the project, starts the server, and opens the workbench in your browser.

**Run in a terminal** Run `pnpm dev` from the repository root to build and start the workbench. After editing the source, press `Ctrl+C` to stop the server and rerun the command. To debug with sample data, run `pnpm dev --demo`.

<a name="复盘一次任务"></a>

## Review a task

Did the agent change only the coordinate conversion? Compare the user’s request below the timeline with the [first edit after compaction](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-edit&lang=en) on the right.

[![Agent Insights showing the TAA session on the left, the timeline and conversation in the center, and the edit from ViewSize to PrevViewSize in TAAHistory.hlsli on the right.](screenshots/screenshot-001.en.png)](screenshots/screenshot-001.en.png)

*The sample messages are translated for this screenshot. The live demo shows the original Chinese text.*

| What to check | Where to look |
| --- | --- |
| Did the agent follow the plan? | Expand activity groups in **Conversation**. Use the timeline to see what each agent did and when they worked in parallel. |
| Which steps might have been unnecessary? | Compare repeated commands and their results in **Events → Operations**. In **Sequence**, follow linked records to see whether the first result arrived before the retry. |
| Did reads stay within scope? | Compare the full path and requested line count with the range returned. Click the result or the dot at the end of the timeline bar to inspect the response. |
| Why did the agent follow an old convention? | Look back from the action and compare loaded memories, project instructions, and session summaries with the current request. |
| Does the final reply match the changes? | Review the diffs in **Files**, then check the test commands and output to see which changes the tests covered. |
| What took the most time? | Hold `Shift` and drag across the timeline to select a range. Open **Statistics** to see durations, overlapping activities, and usage. |

What you can verify depends on the logs. A memory load shows what context was available, but it cannot explain a decision on its own. [Walk through three examples](https://georgehuan1994.github.io/Agent-Insights/docs/?lang=en#examples) · [Investigate unexpected activity](https://georgehuan1994.github.io/Agent-Insights/docs/?lang=en#unexpected-activity)

<a name="数据来源"></a>

## Session sources

The four bundled plugins read session logs on the server host without modifying them. You can configure GitHub Copilot CLI / SDK and local VS Code chat separately.

| Source | Default directory | Environment variable |
| --- | --- | --- |
| [Codex](docs/codex.md) | `~/.codex` | `CODEX_HOME` |
| [Claude Code](docs/claude-code.md) | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| [GitHub Copilot CLI / SDK](docs/copilot.md) | `~/.copilot` | `COPILOT_HOME` |
| [GitHub Copilot · Local VS Code chat](docs/vscode-copilot.md) | `Code/User` | `VSCODE_USER_HOME` |
| [Universe Editor](docs/ued.md) | `Universe Editor` | `UED_HOME` |

The last two paths are relative to the system configuration directory. Windows uses `%APPDATA%`, macOS uses `~/Library/Application Support`, and Linux uses `$XDG_CONFIG_HOME` or `~/.config` if unset.

The workbench stores settings, plugins, and app versions in `~/.agent-insights`. Set `AGENT_INSIGHTS_HOME` to change this location without affecting the session directories above.

<a name="个人部署与维护"></a>

## Self-hosting and maintenance

Run `ainsights serve` to start a personal server. By default, it listens only on `127.0.0.1` and does not open a browser.

> **The workbench requires no login.** Anyone with access can view sessions, install plugins, and run plugin code with the server account’s permissions. Keep the port off the public internet. Follow the [self-hosting guide](docs/deployment.md) to restrict access before connecting remotely.

- **Plugins** Open **Plugins → Manage plugins & updates** or run `ainsights plugin list` to see installed plugins. Install from the official marketplace, npm, a local package, or a directory (CLI only). Each third-party version requires approval. [Plugin installation and approval](docs/plugins.md)
- **Updates** By default, Agent Insights checks for updates periodically and asks before installing. Run `ainsights update status` to see the app and launcher versions or `ainsights settings check off` to disable background checks. [Changelog](CHANGELOG.md) · [Updates and recovery](docs/deployment.md#升级与恢复)
- **Languages** The workbench and CLI include Simplified Chinese and English and support additional language packs. Switching languages leaves conversations, commands, and logs unchanged. [Localization](docs/localization.md)

<a name="开发与贡献"></a>

## Development and contributing

We welcome pull requests for bug fixes, feature improvements, and documentation updates. Please read the [contributing guide](CONTRIBUTING.md) before opening a PR.

From the repository root, build the CLI and check the sample plugin and Japanese preview pack. The optional `archive` directory contains two interleaved requests, an inline failure, and a multipart response.

```sh
pnpm build
node dist/cli.mjs plugin check ./examples/my-agent --bind archive=./examples/my-agent/archive
node dist/cli.mjs language check market/ja.json
node dist/cli.mjs plugin dev ./examples/my-agent --bind archive=./examples/my-agent/archive --port 0
```

- [Architecture](docs/architecture/README.md) · [Release process](docs/release.md)
- [Plugin development guide](docs/architecture/plugin-development.md) · [Activity model and SDK migration](docs/architecture/sdk-interface-refactoring.md) · [Plugin SDK](packages/sdk/README.md) · [Testing tools](packages/testing/README.md) · [Localization](docs/localization.md)

<a name="许可证"></a>

## License

Agent Insights is distributed under the [MIT license](LICENSE). Bundled third-party components and icons retain their respective licenses and copyright notices.
