<h1 align="center">Agent Insights</h1>

<p align="center">还原 AI Agent 的执行过程，发现预期之外的行为</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@agent-insights/cli"><img alt="npm 最新版本" src="https://img.shields.io/npm/v/@agent-insights/cli/latest?label=npm&amp;logo=npm&amp;logoColor=white&amp;color=cb3837"></a>
  <a href="https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml"><img alt="GitHub Actions 构建、测试与发布状态" src="https://img.shields.io/github/actions/workflow/status/georgehuan1994/Agent-Insights/release.yml?event=push&amp;label=release&amp;logo=githubactions&amp;logoColor=white"></a>
  <a href="https://nodejs.org/zh-cn/download"><img alt="Node.js 版本要求" src="https://img.shields.io/node/v/@agent-insights/cli?logo=nodedotjs&amp;logoColor=white&amp;label=Node.js&amp;color=43853d"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/npm/l/@agent-insights/cli?color=2563eb"></a>
</p>

<p align="center">
  <a href="https://georgehuan1994.github.io/Agent-Insights/">产品主页</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/demo/">在线试用</a> ·
  <a href="https://georgehuan1994.github.io/Agent-Insights/docs/">交互指南</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/workbench.md">使用指南</a> ·
  <a href="docs/deployment.md">个人部署</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

Agent Insights 是面向开发者的本地分析工具。它将 **Codex、Claude Code、GitHub Copilot 和 Universe Editor** 的会话日志整理成可搜索的时间轴，串联起一次任务中的对话、工具调用、子代理活动和文件改动。

即使最终只改了两行代码，执行过程也值得回看。Agent 是否在几个目录间反复搜索？有没有读取任务范围之外的内容？哪些项目指令或历史记忆可能影响了它的选择？

![Agent Insights 工作台中按项目排列的 12 段游戏开发会话。中间展开搜索、读取和目录记忆，右侧显示 TAA 着色器的读取参数和 HLSL 源码](screenshots/screenshot-001.png)

## 快速开始

直接[在浏览器中试用](https://georgehuan1994.github.io/Agent-Insights/demo/)，无需安装或提供个人日志。在线版展示 `main` 分支的预览，部分功能可能先于 npm 正式版上线。

### 体验演示会话

演示包含 **12 段游戏开发会话**，Codex、Claude Code 和 GitHub Copilot 各 4 段。全部使用合成数据，不读取你的会话。

左侧会话列表标明了客户端。Claude Code 会话来自 UED 和 Claude CLI，GitHub Copilot 会话来自 VS Code 聊天和 Copilot CLI。

工作台会打开「动态分辨率切换时的 TAA 拖影」。第 1842 帧的渲染比例从 100% 降到 75%，静止的栏杆却出现了重影。右侧的 `Read` 回执显示，着色器用本帧的 `ViewSize` 计算上一帧的采样位置。

用户第一轮只要求定位原因。沿时间轴查看助手何时读取抓帧、派发子代理、修改着色器，再对照第二轮用户授权。也可以切换到「回滚后角色位置跳变」或「关闭关卡预览窗口后崩溃」，[跟着日志复盘三个案例](docs/workbench.md#从演示会话看执行顺序)。

### 在本机试用 npm 正式版

支持 Windows、macOS 和 Linux。安装 [Node.js](https://nodejs.org/zh-cn/download) 22.23.2 或更高版本及 npm 后，运行以下命令。体验结束后，在终端按 `Ctrl+C` 停止服务。

```sh
npx @agent-insights/cli@latest --bundled --demo
```

### 查看自己的会话

个人会话由本机版读取。安装 Node.js 和 npm 后运行以下命令。

```sh
npm install -g @agent-insights/cli
ainsights
```

工作台默认在浏览器打开 [http://127.0.0.1:4317](http://127.0.0.1:4317/)。按 `Ctrl+P` 搜索项目或会话，按 `Ctrl+K` 打开命令面板。回到终端按 `Ctrl+C` 停止服务。

如默认端口已占用，运行 `ainsights --port 0` 自动选择可用端口。添加 `--no-open` 可关闭浏览器自动启动。

## 复盘一次任务

| 复盘问题 | 查看方法 |
| --- | --- |
| 实际执行路径与计划有何不同？ | 在「对话」中展开活动组，沿时间轴查看主助手和子代理分别做了什么，哪些步骤同时进行。 |
| 哪些步骤可能多余？ | 在「事件」中搜索重复的命令或工具调用，比较每次的参数和结果，判断后一次尝试是否获得了新信息。 |
| 读取范围符合要求吗？ | 对照用户指定的范围，核对读取请求中的文件路径、行号和工具返回的内容。 |
| Agent 为什么沿用了旧约定？ | 从具体操作往前查找记忆加载记录、项目指令和会话摘要，与本轮要求及后续操作对照。 |
| 实际改动与最终回复一致吗？ | 在「文件」中核对代码差异，再查看对应的测试命令和输出，确认哪些改动经过了验证。 |
| 时间主要花在哪里？ | 在时间轴上按住 `Shift` 拖动框选区间，在「统计」中查看耗时、并行活动和用量。 |

可追溯的细节取决于原始日志。记忆加载记录能说明当时有哪些上下文可用，仅凭这条记录无法确定 Agent 做出选择的原因。参见[如何追查预期之外的活动](docs/workbench.md#追查预期之外的活动)。

## 数据来源

四个预装插件只读访问服务主机上的会话记录。GitHub Copilot 插件同时支持 CLI / SDK 和 VS Code 本地聊天，两类来源可以分别配置。

| 来源 | 默认目录 | 环境变量 |
| --- | --- | --- |
| [Codex](docs/codex.md) | `~/.codex` | `CODEX_HOME` |
| [Claude Code](docs/claude-code.md) | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| [GitHub Copilot CLI / SDK](docs/copilot.md) | `~/.copilot` | `COPILOT_HOME` |
| [GitHub Copilot · VS Code 本地聊天](docs/vscode-copilot.md) | `Code/User` | `VSCODE_USER_HOME` |
| [Universe Editor](docs/ued.md) | `Universe Editor` | `UED_HOME` |

最后两项相对于系统配置目录。Windows 使用 `%APPDATA%`，macOS 使用 `~/Library/Application Support`，Linux 使用 `$XDG_CONFIG_HOME`，未设置时默认为 `~/.config`。

工作台将设置、插件和应用版本保存在 `~/.agent-insights`，可通过 `AGENT_INSIGHTS_HOME` 更改。该设置不影响上表中的会话目录。

## 个人部署与维护

`ainsights serve` 启动个人服务器，默认只监听 `127.0.0.1`，不打开浏览器。

> **工作台无需登录。** 访问者可以查看会话、安装插件，并以服务账户的权限运行插件代码。请勿将端口直接暴露到公网。远程访问前请按照[个人部署指南](docs/deployment.md)限制访问范围。

- **插件**　通过「插件 → 管理插件与更新」或 `ainsights plugin list` 查看已安装的插件。支持官方市场、npm 和本地安装包，CLI 还支持目录安装。第三方代码需逐版本确认。[插件安装与授权](docs/plugins.md)
- **更新**　默认定期检查，手动确认安装。运行 `ainsights update status` 查看应用与启动器版本。离线使用时可用 `ainsights settings check off` 关闭后台检查。[升级与恢复](docs/deployment.md#升级与恢复)
- **语言**　工作台和 CLI 内置简体中文与英语，支持扩展语言包。切换语言保留原始对话、命令和日志。[语言与本地化](docs/localization.md)

## 开发与贡献

在仓库根目录使用 pnpm 安装依赖并启动演示工作台。

```sh
pnpm install --frozen-lockfile
pnpm dev --demo
```

- [贡献指南](CONTRIBUTING.md) · [架构与产品设计](docs/architecture/design-v2.md) · [发布流程](docs/release.md)
- [插件开发指南](docs/architecture/plugin-development.md) · [插件 SDK](https://www.npmjs.com/package/@agent-insights/sdk) · [测试工具](https://www.npmjs.com/package/@agent-insights/testing)

## 许可证

本项目采用 [MIT 许可证](LICENSE)。随附的第三方组件和图标保留各自的许可及版权声明。
