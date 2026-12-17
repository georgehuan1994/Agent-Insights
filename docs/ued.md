# Universe Editor 会话数据与解析

## 第一章　Universe Editor 概述

### 编辑器与智能体

Universe Editor（简称 UED）是一款面向游戏内容创作的桌面编辑器。作者可以用它编写关卡说明、搜索整套任务文案、比较文件的两个版本，也可以把一项工作交给内置的编程助手。能根据目标选择工具、观察执行结果并继续工作的程序称为智能体（Agent）。在 UED 0.27.0 中，两个内置选项是 Claude Code 和 Codex。[产品介绍](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/README.md)和[随附用户手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/overview.md)分别说明了编辑器的构成和这两个入口。

设想一名关卡编辑正在整理森林关卡的说明。文案里写着「HP 低于 10 时撤退」，术语表规定界面上应使用「生命值」。编辑先请助手查出 `levels/forest.md` 中使用 HP 的位置，读过结果后，再请它把这一处改成「生命值低于 10 时撤退」。第二天，编辑打开昨天的对话，重新查看差异。

在屏幕上，第一次检查、第二次编辑和第二天的查看都能显示文件名。要复原这项工作，得能区分读文件、写文件和重新显示已有结果。编辑器保存的会话列表可以帮助定位这段对话，通信日志记录助手向编辑器报告过什么，文件变更记录保存修改前后的差别。Claude Code 或 Codex 还会按自己的格式保存执行过程。这几种记录各自回答一部分问题。

### 一项工作的参与者

**模型**根据收到的内容生成回复或提出操作请求。**工具**是可以执行的具体操作，具有名称、参数和结果。读取文件时，参数可以是路径，结果可以是文件内容。编辑文件时，参数还可能包括原文和替换文字。一次模型回复中可以有多个工具请求。

**后端**负责组织模型与工具之间的工作。以 Claude Code 为例，后端把读到的文件内容交给模型，模型据此提出编辑请求，工具执行后再交回结果。**宿主**是用户正在操作的应用程序。这里的宿主是 UED，它负责会话列表、输入、权限卡片、对话展示和差异审阅。

**适配器**负责在宿主使用的通信协议和后端自己的接口之间转换信息。UED 与适配器之间使用 Agent Client Protocol（ACP，智能体客户端协议）。在这条连接上，UED 扮演客户端，适配器代表智能体一方。其中，Claude Code 适配器通过软件开发工具包（SDK）接收后端消息，Codex 适配器通过应用服务器（App Server）操作线程、提交输入。以下是本地运行时的主要关系，箭头表示双向通信。

```mermaid
flowchart LR
    U["用户"] <--> E["UED 会话标签页"]
    E <-->|ACP| A["Claude Code 适配器"]
    E <-->|ACP| B["Codex 适配器"]
    A <-->|Agent SDK| C["Claude Code"]
    B <-->|App Server| D["Codex"]
```

一次编辑只需走其中一条路径。把结果转换为协议消息时，适配器可以先报告工具名称，随后送出参数、补丁和完成状态。用户看到的一张编辑卡片，底下可能有六条通知。在另一台设备上重新查看时，还可能再收到一组相似的通知。

### 原生会话与宿主记录

把对话和执行过程写入文件，以便程序退出后仍能读取，称为**持久化**。后端按自己的规则保存的会话记录，称为**原生会话记录**。

在 UED 里选择 Claude Code，编辑器通过 ACP 把任务交给适配器，最终由 Claude Code 保存会话。选择 Codex 时，同样由 Codex 保存自己的线程。**在本地启用持久化时，经由 UED 发起的会话与直接使用同一后端时采用相同的原生格式。** ACP 规定编辑器与适配器怎样传递消息，文件的组织和写入由各自的后端负责。

| 在 UED 中选择的智能体 | 写入原生记录的程序 | 本地默认位置 |
| --- | --- | --- |
| Claude Code | 适配器通过 Agent SDK 启动的 Claude Code 命令行程序 | [按工作目录分组](https://code.claude.com/docs/en/agent-sdk/sessions)的 `~/.claude/projects/<项目目录名>/<会话标识>.jsonl` |
| Codex | 适配器通过 App Server 调用的 Codex | [按日期分组](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/recorder.rs#L1682-L1704)的 `~/.codex/sessions/<年>/<月>/<日>/rollout-*.jsonl` |

这里的 `~` 代表运行后端的用户主目录，`.jsonl` 表示逐行保存 JSON 记录的文件。表中列出的是写入时的常见路径，部分 Codex 文件后来会压缩为 `.jsonl.zst`。Claude Code 与 Codex 各有自己的记录结构。即使使用同一种智能体，启动入口、配置和适配器补充的输入也会影响记录的内容。

以替换 HP 为例。关卡编辑在 UED 中选择 Claude Code，完成替换后关闭窗口。Claude Code 已经把编辑请求和返回写进了项目目录下的原生会话文件。第二天，在相同的数据目录和项目范围内读取 Claude Code 历史，就有可能看到昨天从 UED 发起的对话。两个入口可以读到同一份记录，无需先把 UED 的通信日志转换成 Claude Code 文件。

UED 还在自己的数据目录中保存会话索引、ACP 通信日志和文件变更批次。重新打开历史时，适配器可以按 [ACP 的加载约定](https://agentclientprotocol.com/protocol/v1/session-setup)再次发送这次编辑的结果。一次替换在原生文件、宿主日志和变更批次中都可能留下记录。核对时可以用工具调用标识把它们联系起来，执行次数只计一次。

### 开发历程

早期的开发记录显示，编辑器逐步获得了启动智能体、保存历史、恢复会话和展示文件差异的能力。下表使用[公开仓库](https://github.com/lovebirdsx/universe-editor/tree/v0.27.0)中提交的作者日期，按北京时间列出。提交日期用来说明开发顺序，面向用户的发行日期另列。

| 日期 | 开发里程碑 | 对会话记录的影响 |
| --- | --- | --- |
| 2026 年 5 月 13 日 | [建立代码仓库的基础结构](https://github.com/lovebirdsx/universe-editor/commit/2f60fdd0517bfda5c5bdb189dd3c20dca4c76807) | 可以从桌面应用与公共组件的分工追溯后续服务的来源 |
| 5 月 22 至 23 日 | [加入 ACP 客户端和进程宿主](https://github.com/lovebirdsx/universe-editor/commit/d69560a38441d2b8c4bb2c25c53f8c2d9de8ad11)，[接入 ACP SDK](https://github.com/lovebirdsx/universe-editor/commit/8a8f7e8c59e41aadc87e04f582cdfa0e065626ee) | 窗口经由宿主进程同智能体交换消息 |
| 5 月 23 日 | [重启后恢复历史](https://github.com/lovebirdsx/universe-editor/commit/f4c8eed0dbe819476babdef34266d18a87e72b2f)，[支持切换工作区](https://github.com/lovebirdsx/universe-editor/commit/72c1b18f4e65dd926635a32393f33e5f1d55a7ee) | 会话身份可以跨越一次应用运行，历史目录需要区分工作区 |
| 5 月 25 至 26 日 | [引入连接池](https://github.com/lovebirdsx/universe-editor/commit/1d55acdf20f5f041567f5eef35116c7d487ec055)，[展示工具造成的文件差异](https://github.com/lovebirdsx/universe-editor/commit/cfa73ae1b669428be0837bb5a366a71c1bd23ecf) | 多个操作可以共用连接，工具结果可以进入差异视图 |
| 5 月 30 日至 6 月 2 日 | [内置 Claude 适配器分支](https://github.com/lovebirdsx/universe-editor/commit/4dcdd5e9f177a17339742091e9f6034b3f15f96f)，[保存用量快照](https://github.com/lovebirdsx/universe-editor/commit/6ddb1b55a3e4a07d00976eb0a4b1ee8cede69b9a)，[内置 Codex 支持](https://github.com/lovebirdsx/universe-editor/commit/cac59a1330892b5a666fdf4dea192f7f020ca0b8) | 同一个历史列表需要容纳两个后端的会话，并在下次打开时恢复部分显示信息 |

### 发行版本

从发行说明还可以看出，发起、观看和审阅一次任务的地点逐渐增多。下面选取对会话解释影响较大的版本。日期取自随安装包分发的 `resources/release-notes.json`，链接指向对应版本的发行页。

| 发行日期 | 版本 | 与会话有关的变化 |
| --- | --- | --- |
| 2026 年 10 月 21 日 | [0.20.0](https://github.com/lovebirdsx/universe-editor/releases/tag/v0.20.0) | 编辑器可拆分为多个窗口，同一次应用运行可以有多个观察位置 |
| 11 月 2 日 | [0.22.0](https://github.com/lovebirdsx/universe-editor/releases/tag/v0.22.0) | 时间线可折叠或仅显示消息，画面上可见的条目数随显示方式改变 |
| 11 月 12 日 | [0.23.0](https://github.com/lovebirdsx/universe-editor/releases/tag/v0.23.0) | 手机可以参与电脑上的会话，用户输入和授权不必来自电脑键盘 |
| 11 月 16 日 | [0.24.0](https://github.com/lovebirdsx/universe-editor/releases/tag/v0.24.0) | 触发器可以按时间或外部事件启动工作，出现了无人值守的会话来源 |
| 12 月 2 日 | [0.26.0](https://github.com/lovebirdsx/universe-editor/releases/tag/v0.26.0) | 触发任务的结束判定覆盖后台工作和后续轮次，前台回复结束时仍可能有工作在进行 |
| 12 月 14 日 | [0.27.0](https://github.com/lovebirdsx/universe-editor/releases/tag/v0.27.0) | 会话更改支持连续审阅多个文件，重开会话时可以恢复时间线的滚动位置 |

版本沿革有助于解释同一产品在不同时期留下的差别。举例来说，12 月 15 日安装的版本能连续审阅多个文件，11 月某个窗口曾经显示哪些文件，仍需从那次启动自己的记录判断。

### 版本与样本

书中采用 [UED 0.27.0 的公开源码](https://github.com/lovebirdsx/universe-editor/tree/b11a728b0d4eacdf53c2d5b26415cb29f53a72e6)和同版[中文用户手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/index.md)解释产品行为，协议约定以 [ACP v1](https://agentclientprotocol.com/protocol/v1/session-setup) 为准。类型定义中的省略处会注明。磁盘实例取自 Windows 正式版的本地记录。不同启动目录包含 0.24.0 至 0.27.0 的痕迹，不能从当前安装版本倒推出每个旧窗口使用的版本。

贯穿后文的窗口记作 **W**。它属于 2026 年 12 月 15 日启动的一个窗口。本书按该日晚间复核时的前 8,202 行讲解协议。12 月 17 日再读时，同一文件已有 10,283 行。为使同一条记录可以复核，`W L3758` 始终指这份协议日志从 1 数起的第 3,758 个物理行。JSON 数组按从 0 开始的下标书写，`files[3]` 表示第 4 项。

实例中的用户名、路径、会话标识和工作内容均已替换。实际统计保留原观察日期和数量，目录节选保留文件之间的对应关系。森林关卡是用来演练解析的合成内容。普通会话的入门练习使用末尾为 `4900` 的标识。窗口 W 的跨文件实例另用 `4100` 和 `4101` 指代两份真实会话，并用相同的关卡文件名替代原路径。阅读、核对和末章练习都不需要启动智能体、授予权限或重新执行历史中的操作。

## 第二章　工作区与会话

### 工作区（Workspace）

工作区是编辑器当前打开并组织的一组项目资源。本例的工作区根目录为 `D:\work\atlas`，其中有 `levels\forest.md` 和 `terms.md` 两个文件。在 UED 中打开整个目录时，资源管理器、文件搜索和工作区历史都有了一个共同的范围。

**当前工作目录**（Current Working Directory，`cwd`）是一个进程或一段会话解释相对路径时所用的起点。假定会话在 `D:\work\atlas` 中工作，`levels/forest.md` 指向森林关卡。若在资源管理器里选择 `levels` 文件夹并从该处新建会话，工作目录可以变为 `D:\work\atlas\levels`，同一文件便可以写成 `forest.md`。

[会话管理手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/managing-sessions.md)说明了子项目会话的创建和目录记忆。普通新建还可能沿用本工作区上一次选中的目录。查阅历史时要分别记录窗口打开的位置和会话实际使用的 `cwd`。按工作目录分组的两条会话可能属于同一个工作区，在同一个工作区中打开的两条会话也可以有不同的工作目录。

### 窗口与标签页

一次启动可以创建多个窗口。窗口中有文件编辑区、侧栏和多个标签页。辅助侧栏的 **Sessions** 视图列出会话。打开一行后，会话在编辑区拥有自己的标签页，可以同文件并排查看。列表中的标题用于辨认任务，正文、工具卡片和审阅操作位于打开后的会话中。

[新建会话的操作说明](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/first-session.md)给出了 Windows 下的常用入口。`Ctrl+Alt+N` 对应新建 Agent 会话。用户也可以在 Sessions 视图中使用新建按钮。选择 Agent 会改变之后新建会话的默认后端。已有会话仍要按照其记录中的后端恢复。

空白标签页可以先出现，连接和会话创建随后完成。启动失败的条目在当前界面中可以保留失败提示。一次都没有成功建立的会话，重启后可能找不到历史项。这使得「打开过一个标签页」「已经取得会话标识」「已经发送正文」成为三个可以单独观察的事实。

### 会话（Session）

会话围绕一项工作保存可接续的对话和相关状态。用户发出「检查 `levels/forest.md` 中 HP 的用法」，再根据检查结果提出替换要求。后一次输入沿用先前内容，两个请求属于同一会话。新开一段对话，即使标题和第一句话与上次相同，也会得到另一份会话身份。

时间线按顺序组织用户输入、回复、工具使用和状态提示。界面可以把多条更新合成一张卡片，也可以隐藏部分内容。会话目录则保存标题、工作目录、最近使用时间等用于查找和恢复的信息。时间线上的一条消息通常无法单从目录项中取出。

| 用户操作 | 直接涉及的对象 | 核对时应当寻找的记录 |
| --- | --- | --- |
| 切换到已打开的会话 | 当前选择、标签页 | 活动会话指针、窗口记录 |
| 打开一段旧会话 | 已保存的身份和历史 | 历史项、加载或恢复请求、返回结果 |
| 关闭会话标签页 | 当前打开状态，运行中的任务可能被停止 | 窗口和会话服务日志，历史项可继续存在 |
| 归档 | 列表可见性 | 目录项的 `archived` 标志和筛选条件 |
| 删除历史项 | 历史目录及相应后端的删除处理 | 本地删除标记、后端请求及响应，分别确认结果 |
| 取消当前工作 | 进行中的请求 | 取消通知和该请求的结束原因，另行核对已经产生的变更 |

### 轮次（Turn）

一次普通交互从提交一组输入开始，到智能体给出该次处理的终止结果为止，称为一个轮次。在第一轮中，助手读取关卡文件，报告出现 HP 的位置。第二轮中，助手检查上下文、提出编辑、等待批准、写入文件，最后报告结果。两个轮次里可以发生三次以上的工具调用。第二天重新打开历史时，旧的工具卡片又出现了一次。

要说明数量，先说清楚被数的对象。两次提交可以属于一个会话。第二次提交只要求改一个词，却可能触发多次读取。一次写入可能涉及多个文件。对话中出现两个「完成」标签，也可能分别表示工具完成和整个轮次结束。

运行中追加的引导、后台任务及其自动续接会使请求交错。把每条用户角色消息都当成新的一轮，容易把工具返回和自动续接算作独立输入。更可靠的起点是协议中的发起请求及与之配对的响应，再说明哪些事件位于该区间内。

### 会话的发起位置

**本地窗口**可以直接编辑本机项目。**远程工作区**经由远程连接操作另一台主机上的目录。UED 在远程会话的历史项中可以保存 `authority`，表示运行所在的远程目标。`cwd` 在此时可能是远端的 POSIX 路径。要定位实际写出的文件，须保留主机和路径两部分。当前电脑上恰好存在的同名目录无法替代远端目录。

[移动端](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/mobile.md)可以在电脑已有的会话中发送引导或处理请求。此时用户操作发生在手机，执行仍依附原来的工作环境。[触发器](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/triggers.md)可以按计划或事件发起任务。一个定时汇总任务可以在无人操作键盘时产生新的会话和一系列工具调用。因此协议中的发送方向只能表明消息经由哪一端发出。

### 工具与外部服务

有些工具随智能体提供，例如读取工作区文件。另一些工具由外部程序提供。假设术语表保存在独立的内容管理系统里，管理员可以通过模型上下文协议（Model Context Protocol，MCP）向智能体提供查询术语的工具。MCP 服务器负责提供这项能力，智能体可以在完成一次任务时调用它。[UED 的技能、记忆与 MCP 手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/skills-memory-mcp.md)介绍了在编辑器中管理这类服务的入口。

观察「查词」时可以沿两段通信理解。智能体向工具服务查询术语，属于工具使用过程。适配器把这次查询的名称、状态和结果报告给编辑器，属于 ACP 通信。后者可能保留工具调用标识和结果摘要，未必包含前者交换的每一条消息。启用过一台服务器也无法单独证明本轮使用过它。

### 关联的几种身份

在关系简单的会话中，几个层次的标识可能具有相同的字符串。为了在出现分歧时仍能追溯原始记录，可以先给它们各自命名。

| 层次 | 标识的出处 | 表示的对象 |
| --- | --- | --- |
| 工作区 | `workspaces` 下的文件名 | 一份按工作区保存的状态 |
| 窗口 | 启动目录和 `window-1` 等目录名 | 某次启动中的一个窗口 |
| 连接 | 启动日志和客户端日志中的 `handle` | 一次与适配器通信的连接实例 |
| 历史项 | `acp.sessionHistory.entries[]` 的 `id` | UED 历史服务查找的会话 |
| ACP 会话 | `sessionIdOnAgent`、协议参数 `sessionId` | 适配器对 UED 暴露的会话身份 |
| 后端会话 | Claude SDK 的 `session_id` 或 Codex 的线程标识 | 后端实际接续的历史 |
| 协议请求 | 请求编号和发起方向 | 连接中尚待回答的一次请求 |
| 工具调用 | `toolCallId` | 某个会话中的一次具体工具使用 |

继续用森林关卡作例。工作区可以跨几周持续使用。编辑器关闭后再启动，窗口和连接都已变化，历史项仍可指向同一个会话。后台清空上下文后，适配器还可能保持外层会话身份，转而使用一段新的后端历史。后面会逐层核对这些关系。

## 第三章　本地数据目录

### 安装目录

Windows 正式版的一个安装实例位于 `%LOCALAPPDATA%\Programs\Universe Editor`。`%LOCALAPPDATA%` 是 Windows 为当前用户提供的本地应用数据位置。这个目录下的文件用来运行编辑器。下图保留了同会话有关的程序入口、手册和适配器，省略其他资源。

```text
%LOCALAPPDATA%\Programs\Universe Editor\
├── Universe Editor.exe
└── resources\
    ├── app.asar
    ├── release-notes.json
    ├── docs\user\zh-CN\
    │   ├── index.md
    │   ├── ai-agent\
    │   │   ├── first-session.md
    │   │   ├── managing-sessions.md
    │   │   ├── models-and-cost.md
    │   │   └── reviewing-changes.md
    │   └── git\session-changes.md
    ├── claude-agent-acp\dist\index.js
    └── codex-acp\dist\index.js
```

`app.asar` 是应用程序的打包文件。两个 `dist\index.js` 是不同适配器的入口。为确定当前安装的编辑器版本，可读取可执行文件的版本信息。为确定某次运行使用的版本，还要在那次启动的日志里查找版本字段。更新程序可以替换安装目录里的文件，同时保留早期的用户记录。

### 用户数据目录

同一台电脑上的用户数据根目录为 `%APPDATA%\Universe Editor`。`%APPDATA%` 与 `%LOCALAPPDATA%` 在常见 Windows 配置中指向不同的目录。正式版、开发版和其他用户配置下的数据应分别查看。后端的原生会话还可能位于各自独立的数据根中。

下面的目录根据 2026 年 12 月 17 日的实际文件组织绘制。保留全部七份工作区文件、五个变更范围和有代表性的启动目录。工作区名称和标识经过一致替换，树中同名部分可以直接互相查找。下文的会话数只统计 `acp.sessionHistory.entries`，缺少整个键时单独标明。

```text
%APPDATA%\Universe Editor\
├── state.json                              全局 9 项
├── workspaces\
│   ├── ac677e023e4bf0ce.json              atlas，v8，13 项
│   ├── bf14a7ad25268b10.json              beacon，v8，6 项
│   ├── da7c820f539b9246.json              grove，v8，4 项
│   ├── c63b30a237695ab9.json              river，v8，20 项
│   ├── 54f464e8dc717b36.json              guide，v8，12 项
│   ├── 191b4549715d3993.json              sky，v6，1 项
│   └── bd0e4f085a22902d.json              garden，缺少会话历史键
├── logs\
│   ├── 20261119T210000\
│   ├── 20261203T100000\
│   ├── 20261209T170000\
│   ├── 20261211T160000\
│   └── 20261215T100000\                   窗口 W 所在的启动
└── session-changes\
    ├── ac677e023e4bf0ce\                  清单含 6 个会话
    ├── bf14a7ad25268b10\                  清单含 2 个会话
    ├── da7c820f539b9246\                  清单含 2 个会话
    ├── c63b30a237695ab9\                  清单含 2 个会话
    └── 54f464e8dc717b36\                  清单含 11 个会话
```

四个入口有不同的更新方式。`state.json` 与 `workspaces` 保存最近一份状态，`logs` 按启动和窗口积累观察记录，`session-changes` 按范围和会话组织文件差异。目录树里 `atlas` 有 13 个历史项和 6 个变更会话，二者可以同时成立。一次只读调查足以产生会话历史，未必产生编辑批次。

### 工作区标识（Workspace ID）

文件系统路径和统一资源标识符（URI）可以指向同一目录。`D:\work\atlas` 是 Windows 路径，`file:///D:/work/atlas` 是本例中窗口记录的文件 URI。`file` 表示文件资源，冒号后的前两个斜杠引入主机部分，本例的主机部分为空，第三个斜杠开始绝对路径。

UED 的[主进程存储代码](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/storage.ts#L248-L270)给出了文件名的计算过程。下面保留原函数。`createHash` 来自 Node.js 的 `node:crypto` 模块。

```typescript
export function workspaceIdFromUri(uriString: string): string {
  return createHash('sha1').update(uriString).digest('hex').slice(0, 16)
}
```

散列函数把一串输入字节映射到固定长度的摘要。这里先对 URI 字符串的 UTF-8 字节计算 SHA-1，把摘要写成十六进制，再取最前面的 16 个字符。[按目录读取工作区状态的代码](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/storageMainService.ts#L110-L121)先生成 URI，再调用这个函数。用 Python 标准库可以复核同一件事。

```python
from hashlib import sha1

for uri in ("file:///D:/work/atlas", "file:///d:/work/atlas", "file:///D:/work/atlas/levels"):
    print(uri, sha1(uri.encode("utf-8")).hexdigest()[:16])
```

```text
file:///D:/work/atlas ac677e023e4bf0ce
file:///d:/work/atlas 1392184c82055872
file:///D:/work/atlas/levels d08484a269c56411
```

第一行命中了目录树里的工作区。第二行只改变盘符大小写，第三行将工作区换成了子目录，结果均已变化。对文件系统而言可以等价的两种拼写，参与散列的字节仍可能不同。最稳妥的复核材料是同一次启动的 `window.log` 中实际保存的完整 `workspace` URI。若只能取得一个路径，应核对[该版 URI 生成逻辑](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/packages/primitives/src/uri.ts#L125-L147)，特别注意分隔符和转义。

在这批日志中，22 个窗口的创建记录带有文件 URI。逐字取出 URI 并计算摘要，22 个结果都找到了存在的工作区文件，共涉及 5 份不同文件。其余 9 个窗口记为 `workspace=<none>`。这时不能把字面值 `<none>` 拿去计算工作区标识。全局状态另存于 `state.json`。

### 启动目录与窗口目录

一次启动的日志目录名可拆成日期、分隔符 `T` 和六位本地时间。示例 `20261215T100000` 表示 2026 年 12 月 15 日上午 10 时启动。这里保留实际日期，替换具体启动时刻。下面展开三个目录，省去与会话无关的日志。

```text
logs\
├── 20261119T210000\
│   ├── startupPerf.log
│   ├── window.log
│   ├── acpHost.log
│   ├── window-1\
│   │   ├── acpSessionHistory.log
│   │   ├── acpSessionRestore.log
│   │   └── acpProtocol.log                 404 行
│   └── window-2\
│       ├── acpSessionHistory.log
│       └── acpSessionChanges.log           此窗口未见 acpProtocol.log
├── 20261203T100000\
│   ├── startupPerf.log
│   ├── window.log
│   └── window-1\
│       ├── acpProtocol.log                 1,918 行
│       └── rotated\
│           └── acpProtocol.2026-12-03T08-20-00-000Z.log   12,780 行
└── 20261215T100000\
    ├── startupPerf.log
    ├── window.log
    ├── acpHost.log
    ├── ai-debug.jsonl
    └── window-1\
        ├── acpClient.log
        ├── acpSession.log
        ├── acpSessionHistory.log
        ├── acpSessionRestore.log
        ├── acpSessionChanges.log
        ├── acpLastSessionCwd.log
        ├── acpProtocol.log                 W
        └── acpProtocolErrors.log
```

`window.log` 由应用一侧记录创建窗口的过程。`window-1` 是本次启动中的一个窗口，另一次启动仍可出现 `window-1`。应从启动目录开始保存位置，例如 `20261215T100000/window-1/acpProtocol.log`。同一窗口的 `acpClient.log` 记录连接活动，`acpSessionHistory.log` 记录目录加载，`acpSessionRestore.log` 记录会话补充和恢复，`acpProtocol.log` 记录协议通信。

[日志服务](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/log/logMainService.ts#L228-L264)在文件的估算长度越过阈值后可以把旧文件移入 `rotated`，然后沿用原名继续写入。0.27.0 的[阈值](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/log/logMainService.ts#L40-L51)为 `10 × 1024 × 1024`。[累计长度](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/log/logMainService.ts#L160-L166)用的是 JavaScript 的 `line.length`，单位为 UTF-16 码元。写入按批次进行，因此轮转文件的 UTF-8 字节数未必等于阈值。轮转名中以 `Z` 结尾的时间来自 UTC，冒号和小数点已换成短横线。它同启动目录里的本地时间采用不同的时间基准。

12 月 17 日清点时，30 个窗口有当前协议日志，另在两个窗口发现了旧分段。除了上图的 12,780 行文件，还有一份 13,338 行的旧分段位于 12 月 9 日启动的 `window-4`。旧分段结尾提出的请求有可能在当前文件中才收到响应。读取时应保留分段名及各自的物理行号。

### 文件变更目录

工作区文件名去掉 `.json` 后，可以在 `session-changes` 下寻找同名目录。[变更存储服务](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/sessionChangesStoreMainService.ts#L1072-L1083)在没有工作区标识时另用 `global`。本批五个实际范围都是工作区。每个范围先读 `manifest.json`，其中的 `manifest.sessions` 列出会话。再以完整的会话标识计算文件名。此处使用 [SHA-256 摘要的前 32 个十六进制字符](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/sessionChangesStoreMainService.ts#L857-L859)。

```text
session-changes\
├── ac677e023e4bf0ce\
│   ├── manifest.json
│   └── sessions\
│       └── ce0b7be84645b3bfd78c32eb00c8d4bc\
│           ├── index.json                     4 个文件项，共 10 个批次
│           └── files\
│               └── 572d2d58aa12182949a68b1cbf5a3914.a001a44b8.json
└── bf14a7ad25268b10\
    ├── manifest.json
    └── sessions\
        ├── 528bb8ee446fe0483e225a50c4ff1442.json    86 个文件项
        └── 7a2d53042dccbdb77bdacd8f01402641.json     4 个文件项
```

第一处展开了六个会话中的一个，只列出一个文件分片。工作区内的会话 A 用 `123e4567-e89b-42d3-a456-426614174100` 代表。对这个完整字符串取摘要得到 `ce0b7be84645b3bfd78c32eb00c8d4bc`。在此目录中，`index.json` 保存文件项，`files` 下的分片保存批次。另一些会话还有 `baselines` 子目录，保存用于比较的原始内容。

第二处两个会话的匿名标识分别以 `4200` 和 `4201` 结尾，前面的字符与 A 相同。它们把文件项与批次合在同一份 JSON 里。实测前者 86 个文件项含 34 个批次，后者 4 个文件项含 4 个批次。初次读到这样的目录时，应同时寻找会话目录下的 `index.json` 和直接位于 `sessions` 中的 JSON 文件。

### 记录的格式

JSON 用花括号表示对象，用方括号表示数组。`state.json`、`manifest.json` 和 `index.json` 均按整个文件解析，换行主要服务于排版。JSON Lines（JSONL）以物理行为单位保存一系列 JSON 值。后端会话文件经常采用这种格式。`acpProtocol.log` 则是一份带方向和方法名的文本日志，只有行尾的部分字段使用 JSON。把整行交给 JSON 解码器会在日志头处失败。

相同的文件扩展名也可以保存不同用途的数据。一次对 `ai-debug.jsonl` 的独立清点覆盖 2026 年 12 月 14 日留存的 14 份文件，其中下一处编辑建议 160 条、行内补全 37 条、会话标题 20 条，合计 217 条。它们来自编辑器的辅助功能。在统计 Agent 轮次之前要先看记录的用途。[平台 AI 与 Agent 模型说明](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/models-and-cost.md)介绍了两套模型选择。

在自己的机器上辨认目录时，可以先只列文件名和长度。下面的 PowerShell 命令限于正式版的会话历史文件和当前协议日志，不读取对话内容。

```powershell
$root = Join-Path $env:APPDATA 'Universe Editor'
Get-Item -LiteralPath (Join-Path $root 'state.json') | Select-Object Name, Length
Get-ChildItem -LiteralPath (Join-Path $root 'workspaces') -File -Filter '*.json' |
    Select-Object Name, Length
Get-ChildItem -Path (Join-Path $root 'logs\*\window-*\acpProtocol.log') -File |
    Select-Object @{Name='Launch'; Expression={$_.Directory.Parent.Name}},
                  @{Name='Window'; Expression={$_.Directory.Name}}, Length
```

这些文件可能包含私有正文、命令参数和本机路径。核对字段时可以只输出类型、数量和行号。保留一组替代标识贯穿所有示例，既能检查关联关系，也能避免公开原始会话。

## 第四章　会话索引

### 全局状态与工作区状态

打开一个已有的工作区时，编辑器需要尽快列出上次保存的会话。为此，UED 会在状态文件中保存一份简短的会话目录，这份按标识查找条目的目录称为索引。全局状态和工作区状态采用相似的文件结构，各自维护自己的内容。

先把 `workspaces\ac677e023e4bf0ce.json` 中与森林关卡有关的几项取出来。以下为用于说明字段的合成节选，仅留一条历史项。时间用北京时间 2026 年 12 月 15 日上午 9 时和 9 时 15 分对应的时间戳表示。

```json
{
  "acp.lastSessionCwd": {
    "schemaVersion": 1,
    "cwd": "D:\\work\\atlas"
  },
  "acp.sessionHistory": {
    "schemaVersion": 8,
    "entries": [
      {
        "id": "123e4567-e89b-42d3-a456-426614174900",
        "agentId": "claude-code",
        "sessionIdOnAgent": "123e4567-e89b-42d3-a456-426614174900",
        "title": "森林关卡术语检查",
        "cwd": "D:/work/atlas",
        "createdAt": 1797296400000,
        "lastUsedAt": 1797297300000,
        "hasMessages": true,
        "aiTitle": true
      }
    ],
    "deleted": []
  }
}
```

对象顶层有两个键，键名中间的点号也是字符串的一部分。在 Python 中先取 `state["acp.sessionHistory"]`，再取 `["entries"][0]`。如果先查 `state["acp"]`，就找不到这个对象。JSON 字符串里的 `\\` 表示一个反斜杠，解析完毕后再比较路径。`lastSessionCwd.cwd` 用于记住新建会话时的目录选择，已有条目自身的 `cwd` 才是检查该条会话的起点。

`entries` 中的一项可以在列表里显示为一行。`createdAt` 和 `lastUsedAt` 都是从 1970 年 1 月 1 日 00:00:00 UTC 起算的毫秒数。两者相减得到 900,000 毫秒，即 15 分钟。最近使用时间可以随恢复或发送请求而更新。这 15 分钟中可能包含编辑读文案、查术语表和处理其他工作的时间。

### 历史项（History Entry）

UED 的[持久化结构](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L725-L730)用 TypeScript 描述。下列定义只去掉了注释。`readonly` 约束程序通过该类型修改数据的方式，`[]` 表示数组，字段名后的 `?` 表示允许缺少该字段。

```typescript
interface PersistedShape {
  readonly schemaVersion: number
  readonly entries: readonly AcpSessionHistoryEntry[]
  readonly deleted?: readonly string[]
}
```

`schemaVersion` 是这一块数据的格式版本，`entries` 是历史项数组，`deleted` 保存用户删除过的会话标识。下面节选同一版的[历史项定义](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L62-L100)，只保留身份、位置和时间字段。

```typescript
export interface AcpSessionHistoryEntry {
  readonly id: string
  readonly agentId: string
  readonly sessionIdOnAgent: string
  readonly title: string
  readonly cwd?: string
  readonly authority?: string
  readonly branch?: string
  readonly transcriptPath?: string
  readonly createdAt: number
  readonly lastUsedAt: number
  // 省略显示、用量和其他可选状态
}
```

`agentId` 是 UED 用来选择后端的名字，两个内置值为 `claude-code` 和 `codex`。`sessionIdOnAgent` 指适配器交给 UED 的会话标识。0.27.0 的历史服务明确约定 `id` 与这个值相等。早期条目有过独立的自增标识，现行[读取逻辑](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L1554-L1562)先检查字段，再在内存里把旧 `id` 归一到 `sessionIdOnAgent`。下面两行是对有效条目执行的原始操作。

```typescript
.filter(isValidEntry)
.map((e) => (e.id === e.sessionIdOnAgent ? e : { ...e, id: e.sessionIdOnAgent }))
```

这个约定只涉及 UED 历史服务和 ACP 对端。适配器内部使用的 Claude SDK 会话标识还可能变化。保存原文件中的两个值和读取后使用的值，可以同时解释旧记录的形态与界面现在的选择。

`branch` 是后端报告的分支信息，`transcriptPath` 是它报告的会话文件路径。前者帮助分清同一项目的工作树，后者可以作为定位文件的线索。文件可能已经压缩、搬迁，路径也可能属于远程主机。实际核对时，应在已知的后端数据目录中查找候选文件，并从文件内部核对身份。

### 标题、预览与附属会话

历史项还会保存帮助用户在列表中辨认工作的字段。[后半段类型定义](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L101-L258)中，这些信息多为可选。

| 字段 | 说明 | 在实例中的读法 |
| --- | --- | --- |
| `firstPrompt`、`title` | 初次输入的留存文本与显示标题 | 「检查关卡中 HP 的用法」可以显示成「森林关卡术语检查」 |
| `manualTitle`、`aiTitle`、`derivedTitle` | 手工命名、模型拟题、从输入推导标题的标志 | 解释刷新后仍保留原题的原因 |
| `hasMessages` | 是否已知该会话含消息 | `true`、`false`、缺少字段三种情况分列 |
| `configOptions`、`configLabels` | 选项的机器值与便于阅读的标签 | 同一选项可以同时保留代号和名称 |
| `plan`、`collapseMode` | 计划条目和时间线折叠方式 | 计划进度、可见卡片数与工具完成数分别计量 |
| `usage`、`accumulatedRunningMs` | 上次保存的用量与累计运行毫秒数 | 重新打开会话时可先恢复这些数字 |
| `pinned`、`archived` | 置顶和归档 | 列表排序或筛选改变时仍能追到同一标识 |
| `sideTaskOf`、`sideTaskQuote`、`sideTaskAnchorMessageId` | 侧边任务的父会话、引文和定位消息 | 可从独立的次级讨论追溯到原对话中的位置 |
| `automation` | 自动触发任务的附加信息 | 能帮助区分触发器运行与普通会话 |

侧边任务（Side Task）适合从关卡编辑中另开一段术语讨论。它拥有自己的历史入口，可以回指发起它的会话。后端为完成请求而派出的子代理由后端组织，可能只在原生记录的子文件和工具关联中出现。两种关系应分别依据 `sideTaskOf` 和后端的委派记录建立。

[标题合并规则](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L1336-L1359)会保护已经手工修改、由 AI 拟定或从首条输入推导出的本地标题。后端再次列出会话时可能只给出首条提示语。标题不同并不足以拆成两个会话。工作区内记下的首条提示语也有[长度上限](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L717-L724)，不适合用它替代原生输入全文。

### 格式版本与保存范围

每个顶层状态键独立管理自己的格式。一个工作区可以同时含有 v8 的 `acp.sessionHistory` 和 v1 的 `acp.lastSessionCwd`。在 0.27.0 的[版本常量](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/shared/mobileGateway/sessionHistoryFilter.ts#L8-L13)中，历史项容器写入版本为 8，接受版本为 1 至 8。[反序列化代码](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L1531-L1562)记录了兼容旧字段的办法。

| 历史版本 | 相比前版增加的表示能力 |
| --- | --- |
| v2、v3 | 可记录选择的 MCP 服务器名和上次保存的计划 |
| v4、v5 | 可标记自动修复会话，以及从输入推导的标题 |
| v6 | 可记录删除标识，防止刷新目录时重新导入 |
| v7 | 可区分内部会话，实际保存时过滤内部项 |
| v8 | 可附带自动化任务的信息 |

旧版本缺少相应字段时，读取端沿用旧条目已有的信息。遇到不支持的格式版本或非数组的 `entries` 时，这一版不会把它作为有效历史加载。即使容器有效，条目也要经过[逐项检查](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L1636-L1669)。离线清点应把文件缺失、格式未识别、条目无效和有效空数组区别开来。

[保存过程](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L1522-L1528)会过滤 `internal: true` 的条目。再次加载时，[合并过程](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L1564-L1582)会排除已删除的标识，并优先保留加载完成前已加入内存的同标识条目。这解释了文件中的行数与刚启动时的可见数量为何会有差别。

[目录容量](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L701-L715)也影响留存。0.27.0 的历史目录上限为 100 项，置顶项优先保留且占用总额。未置顶的自动化条目最多保留 30 项，还要受剩余空间限制。删除标识最多保留 500 个。[裁剪代码](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L1594-L1626)按这些条件选择留存条目。某个旧标识今天不在目录里，单凭这一点很难反推当年是否发生过删除。

### 多份目录的合并

12 月 17 日的样本中，全局文件有 9 项，6 份带历史的工作区文件共 `13 + 6 + 4 + 20 + 12 + 1 = 56` 项，合计 65 个来源位置。逐一核对，65 个 `id` 都与各自的 `sessionIdOnAgent` 相同。本批全是本地记录，按 `(agentId, sessionIdOnAgent)` 分组得到 59 个会话键，其中 Claude Code 32 个、Codex 27 个。跨主机清点时还要加上主机范围。

差额来自 6 个 Claude Code 会话。每个都在全局和工作区出现一次。以其中一对为例，以下表格保留两个位置各自提供的字段组合，省去标识和正文。

| 来源 | `hasMessages` | `usage` | `transcriptPath` |
| --- | --- | --- | --- |
| 全局状态 | `true` | 有 | 缺少 |
| 工作区状态 | 缺少 | 缺少 | 有 |

如果只留下 `lastUsedAt` 较大的整条记录，会在保留一端时丢掉另一端独有的字段。实际用两种方法分别统计，可以得到下面的差异。表中的数字均按会话键计数，同一键的一个字段最多计一次。

| 统计项 | 保留每个字段的全部来源 | 只取较新的整条记录 |
| --- | ---: | ---: |
| 会话键 | 59 | 59 |
| 有 `transcriptPath` | 47 | 43 |
| 有 `usage` | 30 | 28 |
| 有 `hasMessages` | 36 | 34 |

下面的程序复现这个比较。它只读取指定的状态文件，在内存中保留原文件和下标，打印汇总数字。它针对上述有效状态文件，遇到未识别的格式会停止，避免默默少算。若在另一台电脑运行，统计值会随留存状态改变。

```python
from collections import defaultdict
import json
import os
from pathlib import Path

root = Path(os.environ["APPDATA"]) / "Universe Editor"
paths = [root / "state.json", *sorted((root / "workspaces").glob("*.json"))]
groups = defaultdict(list)
for path in paths:
    state = json.loads(path.read_text(encoding="utf-8-sig"))
    if "acp.sessionHistory" not in state:
        continue
    history = state["acp.sessionHistory"]
    if history["schemaVersion"] not in range(1, 9) or not isinstance(history["entries"], list):
        raise ValueError("无法识别的会话历史格式")
    for index, entry in enumerate(history["entries"]):
        key = (entry.get("authority"), entry["agentId"], entry["sessionIdOnAgent"])
        groups[key].append((path, index, entry))

print("来源位置和会话键", sum(map(len, groups.values())), len(groups))
for field in ("transcriptPath", "usage", "hasMessages"):
    present = sum(any(field in e for _, _, e in rows) for rows in groups.values())
    newest = sum(field in max(rows, key=lambda r: r[2]["lastUsedAt"])[2]
                 for rows in groups.values())
    print(field, present, newest)
```

这里用 `field in e` 检查键是否存在，只有这样才能把明确的 `false` 计入「字段存在」。65 项中有 30 项为真，6 项为假，29 项缺少 `hasMessages`。若直接用真假判断，后两组共 35 项会落在一起。

### 活动会话与滚动状态

[活动会话指针](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionRestoreCoordinator.ts#L46-L48)的键为 `acp.activeSessionId`。在这次清点中，它出现在 4 个工作区。以含 6 项的工作区为例，指针指向 `entries[2]`，该项按 `lastUsedAt` 从新到旧排列也只排第 3。恢复时若总是选择时间最大的一项，会落到另一段对话。

[滚动状态](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpChatScrollState.ts#L55-L72)的键为 `acp.chatScrollState`，其中 `entries` 存放由标识和值组成的二元数组。`scrollTop` 记录滚动位置，`stuck` 表示是否贴在列表底部，`updatedAt` 给出更新时间，部分条目还会保存定位用的 `anchor`。12 月 15 日的一份状态中有 8 组位置，只有 4 个键在同区历史中命中。剩余位置也不能直接增加到会话总数中。它们可以帮助恢复界面，无法证明用户实际阅读过某段文字。

## 第五章　启动与连接

### 一次启动

以启动目录 `20261215T100000` 为起点。先从 `startupPerf.log` 取出启动时报告的版本，再从 `window.log` 中查找窗口创建过程。下面根据本批记录的格式分别摘取能用于定位的字段，省略了性能测量等其他内容。两个文件独立编号。

```text
startupPerf.log
[10:00:04] [info] startup postUpdate=true cur=0.27.0 prev=0.26.0

window.log
[10:00:00] [info] createWindow start e2e=false dev=false restoredState=true workspace=file:///D:/work/atlas
```

`cur` 是本次启动版本，`postUpdate=true` 和 `prev` 说明这次启动伴随从 0.26.0 到 0.27.0 的更新。`restoredState=true` 描述窗口状态的恢复。窗口在记录启动性能之前已经开始创建，不能按文件名的字母顺序排列跨文件事件。

12 月 15 日核对的 20 个日期时间目录里，有 19 个同时具有启动性能记录和窗口目录。把 `createWindow start` 和 `createWindow created` 按文件顺序核对，31 组记录均可定位到对应窗口。本样本中创建过程没有交错。若同一时刻启动多个窗口，应补查窗口编号、工作区和后续创建结果，保留无法唯一配对的情况。

| 启动时的 `cur` | 有依据的启动数 | 窗口数 | Claude Code 初始化响应 | Codex 初始化响应 |
| --- | ---: | ---: | ---: | ---: |
| 0.24.0 | 6 | 7 | 17 | 7 |
| 0.25.0 | 5 | 13 | 17 | 6 |
| 0.26.0 | 7 | 10 | 14 | 9 |
| 0.27.0 | 1 | 1 | 4 | 1 |
| 合计 | 19 | 31 | 52 | 23 |

表中的初始化是客户端与适配器建立协议关系时进行的握手。统计只覆盖 12 月 15 日检查时各窗口的当前协议日志。75 个响应的 `protocolVersion` 都为 1。两个后端分别报告 `agentInfo.version` 为 `0.85.1` 和 `2.1.1`。这组数字与 `cur`、历史格式 `schemaVersion` 分属不同的版本体系。

### 历史加载

一个窗口打开后，UED 可以先读取所属范围内的本地索引，再向后端查询当前可列出的会话，将结果补入目录。查询目录的协议方法名为 `session/list`。一次响应只含一页时，客户端还可以用 `nextCursor` 继续请求。[恢复协调器](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionRestoreCoordinator.ts#L565-L612)会在指定范围内逐页收集，并对一次查询可取的页数设限。

三种常见的日志措辞各有含义。

| 文件 | 典型字段或短语 | 观察对象 |
| --- | --- | --- |
| `acpSessionHistory.log` | `loaded from WORKSPACE`、`loaded from GLOBAL` | 从工作区或全局状态读取本地目录 |
| `acpSessionRestore.log` | `hydrated`、`hydrate failed` | 向后端取得目录资料并补充会话信息，或在这个过程中失败 |
| `acpSessionRestore.log` | `tryRestoreActiveSession failed` | 尝试恢复选中的具体会话时失败 |

[恢复活动会话的代码](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionRestoreCoordinator.ts#L227-L263)会等待先前保存的标识，检查是否已经有活动会话，随后判断是否应继续自动恢复。因此一次目录加载完成后，可能立即开始恢复某段历史，也可能只停在会话列表。日志中的 `hydrated 0 sessions` 表明本次操作报告了零项。缺少整个文件时，连本次操作有没有运行都还不能确定。

12 月 15 日观察到 30 份目录加载日志，共 44 次加载。其中 14 个窗口各有两次，5 个窗口两次的数量不同。另有 23 份恢复日志，包含 42 条 `hydrated`、2 条 `hydrate failed` 和 3 条活动会话恢复失败记录。下面两份来自单窗口启动的实例，能把三个步骤分开。每列行号指向该列自己的文件。

| 启动日期 | `window.log` | `acpSessionHistory.log` | `acpSessionRestore.log` |
| --- | --- | --- | --- |
| 11 月 24 日，0.24.0 | L1–2 窗口状态已恢复 | L1–2 分别加载 8 项和 2 项 | L1–2 两个后端各报告 3 项，L3 恢复活动会话失败 |
| 12 月 3 日，0.25.0 | L1–2 窗口状态已恢复 | L1 加载 6 项 | L1–2 两个后端各报告 1 项，L3 恢复活动会话失败 |

两份记录的最后一行都报告 `Unknown agent session id`。按失败标识查后来的索引，分别能在全局和工作区找到一对 Claude Code 候选项，但候选目录与失败窗口打开的目录不同。错误行没有提供后端名。能确认的是这次恢复失败。仅凭后来找到的同名标识，仍不能断言失败由切换目录造成。

### 适配器进程

UED 的[内置后端注册表](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpAgentRegistry.ts#L97-L125)分别指定了 `claude` 与 `codex` 两个入口。启动本地适配器时，桌面应用提供 Node.js 运行环境，加载安装目录中相应的 JavaScript 入口。适配器再通过各自的接口连接到 Claude Code 或 Codex。于是同一轮对话中可以同时出现编辑器进程、适配器进程和后端进程的活动。

`acpHost.log` 属于一次启动，记录主进程侧的启动和退出。`acpClient.log` 属于具体窗口，记录窗口侧取得、使用和释放连接的过程。两边用一个句柄（Handle）指代同一个通信对象。`acpProtocol.log` 为节省每行的固定长度，只打印句柄的末六个字符。将这个短值同启动目录、窗口、后端名及连接存在的时间范围放在一起，才能回到完整句柄。

### 连接复用

**连接池**让多个需要通信的操作共享已建立的连接。0.27.0 的[连接键](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpClientService.ts#L506-L511)包含智能体、运行位置和工作目录的比较值。每多一个使用者，引用数增加。释放后引用数减少。归零时，连接可以短时留在池中供下一次使用。[默认宽限时间](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpClientService.ts#L191-L206)为 30 秒。显式驱逐、空闲回收、异常退出也能结束一次连接。

在 12 月 15 日的当前日志中，主进程侧 84 次启动都找到了客户端对应记录，77 个连接在协议日志里留下消息，其中 75 个有初始化记录，2 个从一段正在进行的更新开始。读者可以分别记下启动数、协议中出现的连接数和握手数。用三者中的任何一个直接代替会话数都会重复或遗漏。

窗口 W 的一个 Claude 连接提供了更具体的例子。`acpHost.log` 的 L9、L10 对应它的启动和退出。`acpClient.log` 的 L16 记录连接创建，接下来使用者数量经历 `1 → 2 → 1 → 2 → 1 → 0`。对照同一窗口的协议日志，可以看到这条连接先后承载两个不同的会话。

| W 的物理行 | 发生的操作 | 可辨认的变化 |
| --- | --- | --- |
| L3933–3934 | `initialize` | 协商一次连接的能力 |
| L3935–3937 | `session/new` | 得到第一个会话标识 |
| L3948、L5220、L5226 | 发送输入、取消、收到结束响应 | 这轮结束为 `cancelled` |
| L5230–5231 | 又一次 `session/new` | 连接相同，返回另一个会话标识 |
| L5240、L8100–8101、L8201 | 新一轮输入，其间还发生目录查询，最后收到轮次结束响应 | 列表查询先结束，原轮次随后结束 |

从 L3933 到 L8201 只看到这一条连接上的一次握手。L8101 紧跟目录请求，它所回答的请求与几千行前发出的用户输入不同。要在共享连接中找到每一个响应的归属，需要识别协议本身的消息结构。

## 第六章　ACP 与 JSON-RPC

### 两端的职责

在 `D:\work\atlas` 工作区里，开发者选中 Claude Code，输入「检查 `levels/forest.md` 中的 HP，先说明它的含义」。UED 准备好会话后，把这句话送到适配器。适配器陆续传来读取进度、工具结果和解释文字。最后一个回复到达时，界面上可能已经有了完整的答案。

这一来一往遵循代理客户端协议（Agent Client Protocol，ACP）。在这条连接上，UED 担任客户端（Client），负责组织输入、呈现进展和接收权限选择。内置适配器代表代理（Agent）一端，把请求交给后端，再将后端的活动转换为 ACP 消息。协议中的「代理发来一条通知」只能直接说明客户端收到了这份报告。报告里的工具活动还可以回到后端记录中核实。

ACP 规定一次交互有哪些步骤，消息使用 JSON-RPC 2.0 表述。[ACP v1 的标准输入输出传输](https://agentclientprotocol.com/protocol/v1/transports)把一条 JSON 消息编码成 UTF-8，以换行符分隔相邻消息。适配器从标准输入读取请求，从标准输出发出消息，诊断文字可以另外写到标准错误流。文本内容里的换行写成 JSON 转义序列 `\n`，正文占几行与传输了几条消息是两个计数。

### 请求、通知与响应

远程过程调用（Remote Procedure Call，RPC）让一个程序请求另一个程序完成指定操作。这里的两个程序可以在同一台计算机上运行。操作名称写进 `method`，相关参数放进 `params`。下面三条教学报文来自同一段示例交互，省去了中间的工具活动。第一条由 UED 发出，后两条由适配器发出。每行都是一份独立的 JSON 对象。

```jsonl
{"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{"sessionId":"123e4567-e89b-42d3-a456-426614174900","prompt":[{"type":"text","text":"检查 levels/forest.md 中的 HP，先说明它的含义。"}]}}
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"123e4567-e89b-42d3-a456-426614174900","update":{"sessionUpdate":"agent_message_chunk","messageId":"msg_forest_1","content":{"type":"text","text":"HP 表示生命值。"}}}}
{"jsonrpc":"2.0","id":7,"result":{"stopReason":"end_turn"}}
```

第一条是**请求**（Request）。发送方为这次调用选择了编号 `7`，等待对方作答。第二条是**通知**（Notification）。它带有方法和参数，省去了请求编号，不需要单独应答。第三条是**响应**（Response）。编号 `7` 指回第一条，`stopReason` 给出本轮停止的原因。答案文字已经随第二条通知送达。

[JSON-RPC 2.0 规范](https://www.jsonrpc.org/specification)规定，正常响应包含 `result`，错误响应包含 `error`，两者互斥。错误对象里有数值型的 `code` 和字符串型的 `message`，还可以带上 `data`。请求与响应共用一个编号，响应对象无需重写方法名称。数字 `7` 与字符串 `"7"` 在原始报文里具有不同类型。规范允许请求使用空值编号，但不鼓励这样做，无法识别请求编号的错误响应也会使用空值。

UED 0.27.0 的[协议跟踪器](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpProtocolTracer.ts#L12-L19)用下面的 TypeScript 接口读取这些消息。

```typescript
interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}
```

字段名后的 `?` 表示该字段可以缺省，竖线表示可取的类型，`unknown` 表示读取这一层时尚未规定内部形状。这个接口同时接纳多种报文，具体约束随消息类别和方法变化。例如，读取权限响应时要在 `result` 里找选择结果，读取交互响应时才去找 `stopReason`。跟踪器把空值和缺失的编号都视为没有可用编号，单靠它输出的类别，无法还原所有不规范的输入。

### 初始化与会话建立

正式发送上述请求前，双方先交换一组初始化消息，通常称为握手（Handshake）。客户端在 `initialize` 请求里给出支持的协议版本和客户端能力，代理返回协商结果。以下是窗口日志中一次握手的字段节选。第一行选自请求的 `params`，第二行选自响应的 `result`，保留了文件访问、终端和恢复会话所需的部分。

```jsonl
{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}}
{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"list":{},"resume":{}}},"agentInfo":{"version":"0.85.1"}}
```

这里的 `protocolVersion: 1` 指 ACP 第一版。前面报文里的 `jsonrpc: "2.0"` 指消息采用的 RPC 版本。`agentInfo.version` 在这个样本中属于 Claude Code 适配器，UED 自身和后端各有发布版本。[ACP 初始化规范](https://agentclientprotocol.com/protocol/v1/initialization)把双方的能力分开协商。客户端可以提供读写文件和使用终端的接口，代理可以提供会话列表、加载与恢复。只有在后续日志里找到相应请求，才能确认其中一项能力在这条连接上被调用过。

建立新会话时，UED 发出 `session/new`。以下合成报文展示最基本的参数和返回值。工作目录采用绝对路径，JSON 字符串内的 `\\` 解码后是一个反斜杠。`mcpServers` 是随会话指定的模型上下文协议（MCP）服务器列表，这里没有额外指定服务器。

```jsonl
{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"D:\\work\\atlas","mcpServers":[]}}
{"jsonrpc":"2.0","id":1,"result":{"sessionId":"123e4567-e89b-42d3-a456-426614174900"}}
```

收到响应后，宿主取得了后续交互使用的 `sessionId`。这就补齐了前面三条消息的起点。创建请求编号是 `1`，提问请求编号是 `7`，二者各自配对。只要继续使用这个会话，每一轮发送给代理的 `session/prompt` 都携带同一个会话标识。

### 轮次与内容块

从一次 `session/prompt` 请求到对应响应的交互称为一个提示轮次（Prompt Turn）。请求的 `prompt` 是内容块数组。一个文本块含有 `type: "text"` 和 `text`。同一条输入也可以由多段文字或其他协商过的内容组成。代理处理这次输入时可以多次调用模型，执行多项工具，并向客户端发送多条 `session/update` 通知。

在 ACP 官方 TypeScript SDK 的 [`SessionNotification` 类型](https://github.com/agentclientprotocol/typescript-sdk/blob/5c9bcafe3dae0f9671c12ece9d928506e15b02dc/src/v1/schema/types.gen.ts#L2823-L2842)中，通知参数分为会话标识、更新内容和可选的附加信息。以下仅略去注释。

```typescript
export type SessionNotification = {
  sessionId: SessionId;
  update: SessionUpdate;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
```

`SessionUpdate` 是联合类型，一次更新从多个分支中选取一种。读取时先看 `params.update.sessionUpdate`，再解释这个分支的其他字段。本机记录中常见的分支如下。

| 分支 | 阅读要点 |
| --- | --- |
| `user_message_chunk` | 用户消息的片段，历史加载时也能出现 |
| `agent_message_chunk` | 回答的片段，文本通常在 `content.text` |
| `agent_thought_chunk` | 代理提供的思考内容片段，单独保留其类别 |
| `tool_call`、`tool_call_update` | 一次工具调用的声明及其后续变化 |
| `plan` | 计划及各步骤的状态 |
| `usage_update` | 会话用量报告 |

[ACP 的交互约定](https://agentclientprotocol.com/protocol/v1/prompt-turn)允许同一条消息分多次送达。以「HP 表示」和「生命值。」两个文本片段为例。若它们来自同一会话的同一次交互、分支相同并且具有相同的 `messageId`，就可以保持接收顺序拼成一句话。标识变化意味着另一条消息开始。遇到未提供标识的旧记录，可以依次展示各个片段，同时保留对消息边界的不确定性。`session/update` 也可以出现在轮次外，判断片段归属还需要读它周围的请求和响应。

## 第七章　协议日志

### 窗口日志的格式

在 Windows 的 UED 正式版数据目录下，`logs\<启动目录>\<窗口>\acpProtocol.log` 保存一段时间内这个窗口观察到的协议活动。同一文件里可以有多条连接，每条连接上又可能先后使用好几个会话。适配器进程与 UED 之间传输的消息经过跟踪器整理后，才成为文件里可读的一行。

下面将检查 HP 含义的三条教学报文改写为 UED 0.27.0 的日志格式。时刻、连接和耗时都为示例值。代码块里有三行，阅读器换行显示的长文本仍按一个物理行处理。

```text
[09:30:01] [info] [renderer:1] [claude-code#b27a10] → Request 'session/prompt' (7) [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174900","prompt":[{"type":"text","text":"检查 levels/forest.md 中的 HP，先说明它的含义。"}]}
[09:30:05] [info] [renderer:1] [claude-code#b27a10] ← Notification 'session/update' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174900","update":{"sessionUpdate":"agent_message_chunk","messageId":"msg_forest_1","content":{"type":"text","text":"HP 表示生命值。"}}}
[09:30:06] [info] [renderer:1] [claude-code#b27a10] ← Response 'session/prompt' (7) in 5012ms result={"stopReason":"end_turn"}
```

从左往右读，第一行可以分成以下几部分。

| 片段 | 含义 |
| --- | --- |
| `[09:30:01] [info] [renderer:1]` | 日志时刻、日志级别、渲染进程来源。时刻没有给出日期和时区 |
| `[claude-code#b27a10]` | 适配器标识和连接句柄的末六位 |
| `→ Request` | 从 UED 发出的请求。反方向的箭头 `←` 表示 UED 收到消息 |
| `'session/prompt' (7)` | 方法标签和以文本显示的请求编号 |
| `[session=123e4567-e89b]` | 会话标识的前 13 个字符，便于查找 |
| `params=` 后的对象 | 请求的参数，包括完整的会话标识与内容块 |

[客户端创建跟踪器时](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpClientService.ts#L915-L920)就缩短了连接句柄。[会话标签](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpProtocolTracer.ts#L199-L210)取自参数的 `sessionId` 或 `session_id`。两个会话可以拥有相同前缀，两个连接也可能碰巧具有相同后缀。复查时要结合启动目录、窗口、适配器和客户端连接日志区分连接，在参数中核对完整的会话标识。响应行通常没有会话标签，要经由请求找到会话。

### 日志头与正文

读取日志时，先从行首识别时间、方向、消息类别和方法等文本，再处理尾部的正文。请求和通知通常以 `params=` 引出参数。响应可能有 `in 5012ms result=` 这样的成功形式，也可能有 `in 87ms ERROR error=` 这样的失败形式。只对标记后面的完整值做 JSON 解码，字符串内部的空格、等号或花括号都要保留。例如用户输入「检查 `mode=debug`」，按所有等号切分行就会破坏这句话。

有些行没有完整的 JSON 正文。跟踪器的[逐行读取逻辑](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpProtocolTracer.ts#L73-L129)会等到一条报文结束，再解析内容。超过 `512 × 1024` 长度上限的报文只留下方向和 `<large frame … bytes elided>`。实现测量的是 JavaScript 字符串长度，即 UTF-16 码元数。含有中文的报文转换为 UTF-8 后，实际占用的字节数往往不同，不能据此定位文件偏移。

成功识别报文后，跟踪器还会[处理字段值](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpProtocolTracer.ts#L231-L293)。长度超过 2,048 的普通字符串可留下 `<string 3018 chars>` 一类提示，图片或音频数据可显示为 `<base64 … chars>`，特定凭据字段会变成 `<redacted>`。参数未提供时还可能写出字面文本 `undefined`。这些情况要分别记录。看到一个长度提示，可以说明这个字段曾有内容，无法用提示文字恢复原值。日志仍可能包含其他敏感内容。

跟踪器之后还有文件写入环节。0.27.0 的[主进程日志服务](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/log/logMainService.ts#L40-L95)对单条日志消息另设 65,536 个码元的上限，超过时只写前缀和 `…[truncated … chars]` 标记。这时表面上仍能看到 `params=`，末尾的对象却可能已经不完整。保留截断位置和已知的头部信息即可，不能自行补上后半个对象。

### 双向请求的配对

把发出请求到收到对应响应之间的范围称为请求区间。请求刚出现时，先记为待响应。响应到达后，两端的位置就确定了。协议允许客户端和代理同时向对方发起请求，其中最常见的情形是客户端等待整轮回答，代理又要先取得客户端给出的权限选择。此时存在两个尚未结束的请求。

以下用 **W** 表示 2026 年 12 月 15 日启动目录中一份窗口协议日志，以当天 18:09 复核时的前 8,202 行为范围。行号从 1 开始。表中四行属于同一连接，括号内均为编号 `6`。日志中的 `?` 是跟踪器实际写下的方法占位符。

| W 中的位置 | 消息方向和日志标签 | 正文依据 | 对应关系 |
| --- | --- | --- | --- |
| L34 | → Request `session/prompt` | 带 `prompt` | UED 发起交互 |
| L403 | ← Request `session/request_permission` | 带 `toolCall` 和 `options` | 适配器发起权限请求 |
| L404 | → Response `session/prompt` | `outcome.outcome` 为 `selected` | 按方向和结果内容配给 L403 |
| L2731 | ← Response `?` | `stopReason` 为 `end_turn` | 按方向和结果内容配给 L34 |

从 L34 开始，UED 在等一个向左的响应。到了 L403，适配器也在等一个向右的响应。L404 沿向右的方向返回，选择值能在 L403 提供的选项中找到。此时 UED 仍在等待整轮回答，直到 L2731 才收到符合要求的停止原因。

方法标签错位的原因可以从[跟踪器的待响应表](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpProtocolTracer.ts#L132-L173)看出来。0.27.0 仅在 UED 发出请求时登记编号、方法和起始时间。无论哪个方向出现响应，跟踪器都用编号查表并删除记录。L404 取走了 L34 的登记项，显示 `session/prompt` 和 `90017ms`，L2731 因此只剩 `?` 和 `?ms`。这两个耗时标签都不能直接用于计量权限等待或整轮交互。这个现象发生在日志记名环节，仅凭日志无法推断通信双方把结果交给了错误的调用者。

独立核对可按下列顺序进行。

1. 每条连接分别为 UED 和适配器保留一组待响应请求。遇到请求时记录发起方向、编号、方法、完整会话标识和物理行号。通知单独保存。
2. 遇到响应时，只查找反方向发起、编号相同且尚未结束的请求。原始 JSON 可以区分编号类型，UED 日志头使用 `String(id)`，因而文本 `(7)` 已经不能区分原来的数字和字符串。
3. 核对响应中的结果或错误。方法标签一致时可直接记下对应关系。若标签错位，记录原标签、候选请求和判断依据。若仍有多个候选，保留歧义。
4. 已经完成配对的编号可以再次出现。读到文件末尾还没有响应的请求暂记为未闭合。文件从交互中途开始时，也可能只见响应。

12 月 15 日的统计只取 30 份名为 `acpProtocol.log` 的当前日志，W 截至 L8202，合计 62,333 行。其中 3 行是整帧省略提示。余下有 59,767 条通知、1,281 个请求和 1,282 条响应。按上述方向与编号检查，得到 1,278 对，余下 3 个请求和 4 条响应。共出现 6 次两个方向同时使用相同编号的情况，都涉及交互与权限请求。

### 区间内的通知

通知没有请求编号。要判断一次更新与哪次请求有关，先把范围缩到同一份日志、同一适配器和同一条连接，再比较完整的 `sessionId`。设请求在第 `a` 行，响应在第 `b` 行，更新在第 `i` 行。只有 `a < i < b` 时，更新才能成为该区间的候选。响应中的 `result` 和 `error` 都能确定右端点，二者表示不同的请求结果。

例如，W 的 L5240 发出一次 `session/prompt`，直到 L8201 才收到结果。中间 L8100–8101 又完成了一次 `session/list`。按相邻的请求和响应配对，很容易把一轮长交互截在一次列表刷新处。按编号配对就能同时保留长区间和短区间。

同一方法也可能出现重叠区间。另有一份 6,182 行的日志，同一会话的两个交互区间分别是 L2309–2472 和 L2444–5447。L2447–2452 的六条工具声明同时落入两个范围。第一个区间有 35 条声明，第二个有 560 条，合并计算时两者共有 `35 + 560 − 6 = 589` 个不同的声明位置。六条声明各有自己的工具标识，单凭区间无法把它们唯一分给某一轮。

### 跨文件的请求

当日志轮转时，UED 把旧文件移入窗口下的 `rotated` 目录，再向当前文件写入新消息。[主进程的轮转操作](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/log/logMainService.ts#L228-L263)发生在写入一批日志之前，并不等待某个交互完成。于是同一请求的两端可能分别落在旧文件和当前文件中。

2026 年 12 月 17 日另行检查了两份轮转文件。下表中的「旧」和「当前」各自从 L1 起算。先按启动目录和窗口限定范围，再核对两段中的 Claude Code 连接、请求号和方向。每个请求都在旧文件中发出，响应都在当前文件中到达，停止原因为 `end_turn`。

| 启动日期与窗口 | 旧文件中的请求 | 当前文件中的响应 | 同连接、同会话的更新数 | 其中的工具声明数 |
| --- | --- | --- | ---: | ---: |
| 12 月 3 日，`window-1` | 12,780 行中的 L11314，编号 5 | 1,918 行中的 L1312，标签 `session/prompt` | 1,455 + 1,275 = 2,730 | 279 + 223 = 502 |
| 12 月 9 日，`window-4` | 13,338 行中的 L887，编号 7 | 8,114 行中的 L8112，标签 `?` | 11,261 + 7,919 = 19,180 | 2,128 + 1,456 = 3,584 |

以第二行为例，读取旧 L887 后，登记 UED 发出的编号 7。旧 L1177 出现适配器反向发起的同号权限请求，旧 L1178 向右返回了选中 `allow_once` 的结果。虽然这条响应被记为 `session/prompt`，按方向只能与旧 L1177 配对。读完旧文件时，旧 L887 仍在等待。把这项未完成的请求保留到同一连接的下一段日志，当前 L8112 向左返回编号 7，`result.stopReason` 支持把它配给旧 L887。

上表两个加数分别来自旧文件请求行之后和当前文件响应行之前。当前部分已经包含在前面 30 份文件的统计中，不能再把两段合计追加到原有总数里。如果只掌握当前文件，保留「缺前置请求」的判断有其依据。补入轮转文件后，还要重新检查原来单独出现的响应。

## 第八章　工具调用与权限

### 声明与局部更新

开发者确认 HP 的含义后，继续输入「把关卡说明里的 HP 改成生命值」。代理准备编辑文件，UED 显示一个工具条目。这一条目可以多次变化，最初只显示操作名称，随后补上文件位置和结果。下列三行是合成的 `session/update` 参数，省去了消息外层和中途的权限交互。

```jsonl
{"sessionId":"123e4567-e89b-42d3-a456-426614174900","update":{"sessionUpdate":"tool_call","toolCallId":"toolu_forest_edit","title":"修改关卡说明","kind":"edit","status":"pending"}}
{"sessionId":"123e4567-e89b-42d3-a456-426614174900","update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_forest_edit","locations":[{"path":"D:\\work\\atlas\\levels\\forest.md","line":9}]}}
{"sessionId":"123e4567-e89b-42d3-a456-426614174900","update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_forest_edit","status":"completed","content":[{"type":"diff","path":"D:\\work\\atlas\\levels\\forest.md","oldText":"HP 低于 10 时撤退。","newText":"生命值低于 10 时撤退。"}]}}
```

第一行的 `tool_call` 是声明，`toolCallId` 用来追踪这一项操作。`title` 是适合阅读的标题，`kind` 是操作类别，如 `read`、`edit` 和 `execute`。后两行的 `tool_call_update` 只传递发生变化的部分。第二行提供文件位置，其中 `line` 从 1 开始计数。第三行报告完成，`content` 中的差异块给出修改前后的文字。

在 [ACP v1 的工具调用约定](https://agentclientprotocol.com/protocol/v1/tool-calls)中，更新通过标识找到原来的工具条目。更新里的 `content` 数组整体替换先前的内容，`rawInput` 和 `rawOutput` 则可以保存工具原始输入和输出，更新中省略它们或给出空值时保留先前的值。拼接文本消息片段的规则不能直接用来拼接工具内容数组。

官方 SDK 的[工具状态类型](https://github.com/agentclientprotocol/typescript-sdk/blob/5c9bcafe3dae0f9671c12ece9d928506e15b02dc/src/v1/schema/types.gen.ts#L248)列出了四个取值。

```typescript
export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";
```

`pending` 表示还在等待，可能是输入尚未传完，也可能在等授权。`in_progress` 表示代理报告正在进行。`completed` 和 `failed` 是成功与失败两种终态。在示例中，第二行只补充了位置，读到这一行时已知状态仍然是 `pending`。第三行直接报告 `completed`。记录中没有出现过 `in_progress`，无需补写一个推测的开始时刻。

### 并行调用的顺序

在一次交互内，可以按适配器、完整会话标识和工具标识关联这些更新。核对时同时保留日志和行号，这样再遇到同一个调用的历史展示，也能区分各次观察。在 12 月 15 日的 30 份当前协议日志里，Claude Code 一侧的 32,192 条工具更新中有 16,433 条省略了 `status`。仅看有没有更新，很难判断一项工具已经完成。

W 中有一次委派，L534 记录了主代理发起的任务。子代理在同一条原生消息中发出四次命令调用。该消息在子代理文件的 L38，共五个内容块，数组下标从 0 开始，四个调用占下标 1 至 4。按各自的调用标识追踪，得到以下对应关系。

| 子文件中的调用 | W 的工具声明 | W 中没有状态的更新 | W 的完成更新 | 子文件中的结果 |
| --- | ---: | ---: | ---: | ---: |
| L38[1] | L614 | L630 | L634 | L39 |
| L38[2] | L616 | L633 | L637 | L42 |
| L38[3] | L618 | L632 | L635 | L40 |
| L38[4] | L620 | L631 | L636 | L41 |

沿 W 的物理行向下读，第一批更新按 1、4、3、2 到达，完成更新的次序是 1、3、4、2。后一种次序也与子文件的结果排列相符。若把 L630–633 当成四次完成，就会把第三和第四个调用的先后关系颠倒。即使此例的完成顺序与原生记录吻合，跨文件核对仍要使用调用标识，不能据位置推出一一对应。

### 权限请求与回复

执行某些工具前，代理会反向发出 `session/request_permission`，由客户端从给定选项中作出选择。回到编辑关卡说明的教学报文。把下面两条消息放在位置更新与完成更新之间，就能看到工具记录和权限请求各自使用的编号。

```jsonl
{"jsonrpc":"2.0","id":4,"method":"session/request_permission","params":{"sessionId":"123e4567-e89b-42d3-a456-426614174900","toolCall":{"toolCallId":"toolu_forest_edit","title":"修改关卡说明","kind":"edit"},"options":[{"optionId":"once","name":"允许本次编辑","kind":"allow_once"},{"optionId":"deny","name":"拒绝本次编辑","kind":"reject_once"}]}}
{"jsonrpc":"2.0","id":4,"result":{"outcome":{"outcome":"selected","optionId":"once"}}}
```

先用编号 `4` 和方向把第二行配给第一行。再按 `result.outcome.outcome` 分支读取结果。值为 `selected` 时，用旁边的 `optionId` 查找请求中相同标识的选项。`once` 对应 `allow_once`，表示本次选择允许。最后用 `params.toolCall.toolCallId` 回到工具声明。权限参数中的对象名是 `toolCall`，普通会话通知中的对象名是 `update`。

若 `outcome.outcome` 为 `cancelled`，表示本次权限交互取消，没有选项可供反查。`reject_once` 则是选中的一个拒绝选项。两种结果在记录里可以分清。一个请求中还可能有多个 `kind` 相同的选项，例如 W 的 L8099 给出了五个选项，其中三个都标为 `allow_always`。要辨认具体授权范围，需要保留选项标识和说明。客户端也可以按照设置自动选择，日志里的选择结果不足以确认有人按下了某个按钮。

### 工具、权限与轮次的结果

在 W 中，L5240 开始的一轮交互持续到 L8201。取这个区间末段，按会话和工具标识检查 L8096 的一项操作，就能把三种结果分别读出。

| 位置 | 记录 | 到该处可以确认的事实 |
| --- | --- | --- |
| L8096–8097 | `tool_call` 为 `pending`，第一次更新没有状态 | 工具仍在等待 |
| L8099 | 编号 333 的权限请求 | `toolCallId` 指向 L8096 |
| L8106 | 向右的编号 333 响应 | 结果为 `cancelled`，没有选中权限选项 |
| L8107 | `tool_call_update` 为 `failed` | 同一工具报告失败 |
| L8201 | 对编号 13 的 `session/prompt` 返回 `end_turn` | 这一轮正常结束 |

如果只读到 L8103，已经能看到工具和权限请求，尚不知道任何一项的最终结果。后来追加的 99 行包含了上述三个结果。原来处于未闭合交互中的 444 条工具声明也获得了可核对的右端点。原生主文件同期由 514 行增至 518 行，L515 的错误返回指回 L512 的工具声明。给出结论时，注明读到了文件的哪一行，就能解释两次检查所见的差异。

[ACP 的取消流程](https://agentclientprotocol.com/protocol/v1/prompt-turn)还区分取消通知与轮次响应。UED 发出的 `session/cancel` 是通知，本身没有响应。代理结束工作后，针对原来的 `session/prompt` 返回 `stopReason: "cancelled"`。W 的 L3948、L5220、L5226 依次对应先前另一轮的请求、取消通知和按方向补配的轮次响应。不要把这一轮的取消结果带入 L5240 开始的新一轮。

### 迟到的权限响应

2026 年 11 月 19 日的两次启动各有一个 `window-1`。其中一份协议日志有 404 行，另一份有 81 行。下面只读第二次启动的 81 行 Codex 协议日志。L29 发出交互请求，L70、L72 各声明一个正在进行的工具，后面紧跟各自的权限请求。把两组记录拆开，可以看到以下顺序。

| 工具声明 | 权限请求 | 权限响应 | 工具状态更新 |
| --- | --- | --- | --- |
| L70 | L71，编号 0 | L74，`cancelled` | L75，`failed` |
| L72 | L73，编号 1 | L79，选项为 `allow_once` | 文件内未见同键更新 |

L78 已经收到整轮的 `cancelled` 响应，L79 才看到第二条权限答复。按规范，客户端取消轮次时应以取消结果答复仍在等待的权限请求。这里保留日志实际呈现的次序和选项，无法据此判断客户端作出选择的具体时刻，也无法确认代理采用了这一选择。若读到 L78 就清除所有待响应请求，L79 与 L73 的联系也会丢失。分别保存轮次、权限和工具的结果，才能完整描述这次交互。

## 第九章　历史加载与连接恢复

### 历史回填

开发者第二天再次打开关卡说明的会话，UED 需要恢复已经显示过的文字和工具记录。另一种情形是对话仍在屏幕上，适配器进程退出，编辑器需要建立新连接。两种操作都能让人继续交谈，但第一种还需要把过去的内容重新送到界面。这里把重新传送已有消息的过程称为历史回填。

[ACP v1 的会话建立规范](https://agentclientprotocol.com/protocol/v1/session-setup)为这两种需求定义了不同的方法。握手结果里的能力字段决定了哪些方法可以使用。

| 目的 | 能力字段 | 实际请求 | 返回前的历史消息 |
| --- | --- | --- | --- |
| 打开已有会话，重建时间线 | `agentCapabilities.loadSession` 为真 | `session/load` | 代理通过 `session/update` 重放会话历史，再返回加载结果 |
| 已有时间线，重新接续 | `agentCapabilities.sessionCapabilities.resume` 已声明 | `session/resume` | 代理恢复会话上下文，返回前不重放历史 |

两种请求都可以携带会话标识、工作目录和 MCP 服务器列表。下面是关卡说明会话的两次独立操作，第一行用于重新打开，第二行用于后来的一次断线重连。两条连接各自完成握手后都使用了编号 `2`，示例只列请求。

```jsonl
{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"123e4567-e89b-42d3-a456-426614174900","cwd":"D:\\work\\atlas","mcpServers":[]}}
{"jsonrpc":"2.0","id":2,"method":"session/resume","params":{"sessionId":"123e4567-e89b-42d3-a456-426614174900","cwd":"D:\\work\\atlas","mcpServers":[]}}
```

会话标识相同，说明请求都指向同一段会话。第一条请求之后，可能依次出现原来的用户输入、助手对 HP 的解释、编辑操作和最终答复。当这些消息再次出现时，记录的是编辑器接收历史的时间。第二条请求结束后，客户端可以在已有内容下方继续显示新的回答。

### UED 的恢复路径

在 UED 0.27.0 中，按照[会话管理手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/managing-sessions.md)从历史列表恢复会话时，界面先确认工作区和运行环境。其他工作区的会话可能只允许预览。对于需要重新加载的会话，[会话服务](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionService.ts#L1688-L1868)检查加载能力，进入历史回放状态，调用 `loadSession`，成功返回后结束回放。界面上写着「恢复」，对应的协议方法可以是 `session/load`。

当已经打开的会话断开连接时，[重连流程](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionService.ts#L1967-L2112)可以重新取得连接并发送 `session/resume`。这一版有一项容易混淆的实现细节。普通重连路径在调用前也检查 `agentCapabilities.loadSession`，而 ACP 规范为 `session/resume` 单独规定了 `sessionCapabilities.resume`。核查特定连接时，应分别保留初始化结果中的两个字段，再查看日志里发出的方法。

还有一类刚建成的会话，后端尚无可供恢复的消息。UED 用[历史条目中的两个条件](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionHistory.ts#L682-L684)判断能否走空会话重建路径。

```typescript
export function isTranscriptlessEmptyRow(entry: AcpSessionHistoryEntry | undefined): boolean {
  return entry?.hasMessages === false && entry.sideTaskOf === undefined
}
```

只有明确记录了 `hasMessages: false`，同时没有 `sideTaskOf` 这一侧边任务来源标识，条件才成立。缺少 `hasMessages` 的旧条目不会通过这项判断。走重建路径时可以发出 `session/new` 并绑定新的会话标识。两个标识先后出现，只能作为继续寻找重建记录的线索，不能仅凭先后关系断定它们代表同一项工作。

### 同一会话的两次恢复

2026 年 12 月 11 日启动目录下有一份 6,129 行的日志。沿会话标识核对首次加载与后来的重连，可以把它分成以下几个区间。

| 位置 | 记录 | 观察结果 |
| --- | --- | --- |
| L5–5977 | `session/load` | 同连接、同会话的更新有 5,942 条，其中 2,554 条是工具声明 |
| L5984–5985 | `initialize` | 新连接完成握手 |
| L5986–5989 | `session/resume` | 恢复原会话，区间内没有 `session/update` |
| L5990–5995 | 两次 `session/set_config_option` | 两条会话更新出现在配置请求期间 |
| L5996–6106 | `session/prompt` | 继续下一轮交互 |

在 L5986 和 L5989 之间还有两条通知，方法分别是 `_auth/status_update` 和 `_universe/background_activity`。它们没有使用 `session/update`，故不计入历史更新。再往后，L5991 和 L5992 虽然是会话更新，已在恢复响应之后。逐一检查方法和边界，就能区分「这个区间内没有会话更新」和「这段时间没有通信」。

再把同一套计算应用到 12 月 15 日的 30 份当前协议日志，不含轮转文件。每次只统计同连接、同会话、严格位于对应请求和响应之间的 `session/update`，按响应中的 `result` 或 `error` 分组。

| 后端与方法 | 返回形式 | 次数 | 区间内的会话更新 | 其中的工具声明 |
| --- | --- | ---: | ---: | ---: |
| Claude Code，`session/load` | 结果 | 14 | 18,370 | 8,303 |
| Claude Code，`session/load` | 错误 | 2 | 0 | 0 |
| Claude Code，`session/resume` | 结果 | 9 | 0 | 0 |
| Codex，`session/load` | 错误 | 3 | 0 | 0 |

九次成功接续和五次加载错误都没有会话更新。要判断恢复是否成功，仍需读取相应的响应。Codex 的三次错误均来自那份 81 行日志，分别在 L8–15、L17–18 和 L19–20。接着 L21–22 创建了另一个会话。日志没有说明新建是用户主动选择还是程序自动处理，也没有提供成功加载 Codex 历史的样本。

### 一次编辑的三次展示

以一次实际的 Claude Code 编辑为例，记作 U1。它在三份不同的窗口日志中都有完整的会话标识和工具标识。以下日期取自启动目录，行号按各自文件计算。

| 启动日期与文件 | 请求区间 | 工具记录 | 请求耗时 |
| --- | --- | --- | ---: |
| 11 月 24 日，第一份 | `session/prompt` L1254–3331 | L2826 待处理，L2827、L2828、L2829、L2831 为局部更新，L2834 完成 | 728,424 毫秒 |
| 11 月 24 日，第二份 | `session/load` L7–975 | L209 待处理，L210 完成 | 1,786 毫秒 |
| 11 月 25 日，第三份 | `session/load` L7–975 | L209 待处理，L210 完成 | 6,467 毫秒 |

逐行核对，第一份文件有六处工具记录，后两份各有两处，共十处。只数 `tool_call` 声明，三份文件各有一条。再按同一后端的会话标识和工具标识归组，得到一个调用。它在交互期间出现一次，在加载历史时又出现两次。表中的耗时各自覆盖整个请求，不能用来估算这次编辑实际花了多少时间。

继续沿同一标识检查，Claude Code 主会话中能找到一条工具声明和一条对应返回，UED 的文件变更记录中能找到一个批次。批次含有一个补丁片段，旧范围为六行，新范围为七行。这样，三次界面展示、一对原生调用与返回、一个文件变更批次就可以逐项对照。要确认编辑后的文字后来是否又被修改，还需要查看后续的文件历史。

## 第十章　Claude Code 适配器

### 查询与消息

在 UED 中选择 Claude Code 后，窗口通过 ACP 把输入交给随编辑器分发的 Claude Code 适配器。适配器借助 Anthropic 的 Claude Agent SDK 与 Claude Code 通信。SDK 是一组供程序调用的接口。在这里，适配器用它启动 Claude Code 命令行进程，持续提交输入，接收回复、工具事件和任务通知。

以 Windows 版 UED 0.27.0 为例，安装目录中的 `resources/claude-agent-acp/dist/` 包含适配器程序和版本清单。该构建的适配器版本是 `0.85.1`，清单列出的 SDK 版本为 `0.3.287`，Claude Code CLI 版本为 `2.1.287`。协议握手里的 `agentInfo.version` 描述适配器。要核对实际使用的 CLI 版本，可以再找内层初始化消息中的 `claude_code_version`。即使两个历史窗口报告相同的版本号，日志也未必保存了足够信息来确认两个程序逐字节相同。

`query` 是 SDK 提供的查询入口。[Anthropic 的 TypeScript 接口文档](https://code.claude.com/docs/en/agent-sdk/typescript)给出以下函数签名。

```typescript
function query({
  prompt,
  options
}: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}): Query;
```

`string` 可以容纳一次提交的文本。`AsyncIterable<SDKUserMessage>` 可以在程序运行过程中陆续提供用户消息。例如，用户等助手查完目录，再补充一句「仅检查关卡说明」，第二条消息可以在第一条之后进入同一条输入流。返回的 `Query` 对象允许适配器逐条等待输出。UED 随附的适配器把[输入队列交给查询](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L11659-L11681)，再把读到的消息转换成窗口能够处理的通知。

```text
UED 窗口  ←── ACP ──→  Claude Code 适配器  ←── SDK 消息 ──→  Claude Code CLI
    │                                                            │
    └─ acpProtocol.log                                            └─ 项目下的会话 JSONL
```

窗口日志保留左侧的通信。Claude Code 会话文件保留右侧运行时写入的历史。两份记录之间经过了筛选和转换。例如，适配器可以把一部分输入参数先发给窗口，在参数完整后再发一次更新。Claude Code 可能只在一块 `tool_use` 中保存完整参数。对照两端时，先辨认同一个工具调用，再比较各自保留下来的内容。

### Claude Code 的入口标记

在窗口 W 对应的一份 269 行原生会话文件中，最早带有 `entrypoint` 的记录位于 L3。下面只取这一行的三个顶层字段。

```json
{"type":"user","entrypoint":"universe-editor","version":"2.1.287"}
```

`type` 表示记录类别，`entrypoint` 表示写入这条记录时所用的入口，`version` 表示 Claude Code 的版本。UED 0.27.0 随附的[适配器为查询设置环境变量](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L11448-L11457) `CLAUDE_CODE_ENTRYPOINT=universe-editor`，使原生命令行的历史恢复功能也能找到这类会话。宿主或调用方[可以显式覆盖这个默认值](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/tests/create-session-options.test.ts#L464-L495)。

一段会话可以在不同客户端之间接续。要考察最初的入口，应先从文件开头寻找属于本会话的记录，再将它与 UED 的新建请求和初始化消息核对。若只在后半段看见 `universe-editor`，可以确认该段带有 UED 标记，较早部分的来源仍需另行查证。

### 外层会话与内层会话

**外层会话**指窗口借助 ACP 访问的会话，**内层会话**指 Claude Code 正在使用的会话。SDK 在初始化消息中用 `session_id` 标识自己的会话。适配器可以通过扩展通知 `_claude/sdkMessage` 发出经过筛选的 SDK 消息。[发送通知的代码](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L5267-L5275)保留了两个标识。下面取通知的 `params` 字段作节选，两个 UUID 均已替换。

```json
{
  "sessionId": "123e4567-e89b-42d3-a456-426614174100",
  "message": {
    "type": "system",
    "subtype": "init",
    "session_id": "123e4567-e89b-42d3-a456-426614174101",
    "claude_code_version": "2.1.287"
  }
}
```

`sessionId` 由适配器提供，`message.session_id` 来自 SDK。按上例的写法，用 A 代表末尾为 `4100` 的标识，用 B 代表末尾为 `4101` 的标识。对照磁盘时，各自在 Claude Code 的项目目录下寻找同名主文件，并用内部记录的 `sessionId` 复核。普通工具通知往往只有外层标识。缺少初始化通知时，不能单凭一处异名文件就建立 A 与 B 的关系。

以 2026 年 12 月 15 日的窗口日志 W 为例，以下使用截至北京时间 18 时 09 分的前 8,202 行。A、B 在同一项目下分别对应 269 行和 793 行的主文件。W 的第 21 行只要求适配器转发 SDK 的 `system/init` 消息。此次留存的 30 份日志里共找到 43 条这样的扩展通知，其中 40 条的两个标识相同，其余 3 条都在 W 的同一条连接上。

### 计划确认与上下文切换

计划模式允许助手先整理执行步骤。计划完成后，UED 显示计划确认卡。[0.27.0 的模式说明](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/modes-and-thinking.md)区分了保留上下文与清空上下文两种继续方式。手动选择清空上下文后，助手可以从已经确认的计划开始工作。用户在窗口里仍然沿着原对话往下读，后端却需要一份新的上下文。

把 W 和两份原生文件排在一起，就能观察到这个过渡。表中 `L` 开头的数字是各自文件内从 1 起算的行号。

| 位置 | 记录 | 对照依据 |
| --- | --- | --- |
| W L34、L35 | 提交 `session/prompt`，收到初始化通知 | 外层 A，内层 A |
| W L1662、A L265 | 请求退出计划模式，工具名为 `ExitPlanMode` | 工具调用标识一致 |
| W L1665、L1667 | 权限请求列出 `exit-plan-clear-auto`，应答选中该项 | 同连接、相反方向、同一请求号，选项在原列表中 |
| A L266 | 返回块标有 `is_error=true`，拒绝分类为 `user-rejected` | `sourceToolAssistantUUID` 指回 A L265 |
| W L1668 | 工具状态为 `completed`，仍带 `nonExecutionKind=user-rejected` | 同一调用，未附 `rawOutput` 和 `content` |
| W L1670–1672 | 模式更新为 `auto`，配置更新，新初始化通知到达 | 外层 A，内层 B |
| B L3、L18 | 出现一条用户角色消息，随后出现工具声明 | B L18 的调用标识与 W L1675 相同 |

这里的两个状态分别描述两件事。旧查询要停止沿原上下文执行，旧工具在 A 里留下了拒绝分类。计划确认卡已经完成了选择，适配器对[本次切换涉及的那一个工具](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/exit-plan.ts#L12-L28)删除原始输出和内容，并把发给窗口的状态改为完成。将 `user-rejected` 直接译成「用户拒绝了计划」，就解释不了选项记录与随后开始的工作。

适配器先[取出计划正文并去除首尾空白](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L10409-L10420)，再[保留进行中的回合](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/clear-context-coordinator.ts#L117-L161)，把原外层标识作为 `publicSessionId` 交给新查询的创建流程。此时[创建查询的代码](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L11659-L11672)为 SDK 另取一个会话标识。新队列接收由计划生成的继续消息，原先的 ACP 请求仍在等待结果。

本例有两项额外检查。W L34 的 `_meta.messageId`、A L3 的 `uuid` 和 B L3 的 `uuid` 相等。两份文件里这两条消息的 `origin.kind` 都为 `human`，但 `promptId` 和正文不同。把 A L265 的 `input.plan` 按适配器的续接规则转换，所得文本与 B L3 逐字符相同。保留计划原有的首尾空白时，比较结果不同。切换处没有新的 `session/prompt`。因此这里能确认一次外部提交、一次适配器续接和两条原生用户角色记录。

### 初始化区间

把同一连接中属于外层 A 的初始化按行号排列。每次初始化开始一个观察区间，遇到同一外层会话的下一次初始化便划出新的一段。连接结束时，当前区间也随之结束。对每段里出现的工具声明，先在该段给出的内层会话中查找同标识的 `tool_use`，再比较工具名称和父调用。

| W 初始化行 | 外层与内层 | 宿主声明数 | 在该内层会话中找到的声明 |
| --- | --- | ---: | --- |
| L35 | A → A | 265 | 主文件 71，子文件 192 |
| L1672 | A → B | 112 | 主文件 111 |
| L2732 | A → B | 0 | 无 |
| L2773 | A → B | 209 | 主文件 108，子文件 100 |

后三段合计 321 次声明，其中 319 次能在 B 中找到唯一的同标识、同名调用。另两次需要保留为未匹配。假如把 W 中所有的 A 都改为 B，最早一段已经在 A 中核实的 263 次调用就会失去出处。保留两套身份还能解释同一份变更索引中出现来自另一份原生文件的编辑。

### 子代理与并行工具

Claude Code 可以用 `Agent` 工具把任务交给子代理。父调用保存在主文件里，子代理的工作另存为 `subagents/agent-<代理标识>.jsonl`。同名的 `.meta.json` 文件里，`toolUseId` 给出父调用标识。适配器还可以在子工具更新的 `_meta.claudeCode.parentToolUseId` 中附上同一个值。这样就能先找到负责这项工作的子代理，再查它实际使用的工具。

W L534 与 A L107 对应同一次派发。把这个父调用记为 P，再把子文件 L38 下标 2 的那次命令记为 Q。两者负责连接不同层次的记录。

| 核对过程 | 使用的键 | 得到的位置 |
| --- | --- | --- |
| 从主文件找到派发 | A L107 中 `Agent` 的 `id` 等于 P | W L534 的 `toolCallId` 和子文件元数据的 `toolUseId` |
| 从派发找到子工具 | 子工具的 `parentToolUseId` 等于 P | W 中属于同一次派发的一组调用 |
| 从子工具找到结果 | 子文件 L38[2] 的 `id` 等于 Q | W L616 的 `toolCallId`、子文件 L42 的 `tool_use_id` |

如果拿 P 直接查命令结果，找到的将是父任务的回执，无法分清它派发后执行的四条命令。沿 Q 再查 W，L633 先传来补充信息，到 L637 才出现终态。[适配器的增量处理](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L13515-L13535)会在部分输入可读时补充已有工具的信息。这类更新可以早于工具执行结果。

### 后台任务

有些工具把任务放到后台后立即返回。B L302 的 `Bash` 在 L306 收到 `is_error=false` 的结果，同时得到 `backgroundTaskId`。这条记录可以说明任务已交给后台。要核实后台工作本身的结局，还需要把任务标识与工具调用标识保留下来。

B L313 的附件带有任务通知，里面的 `task-id` 和 `tool-use-id` 同时吻合，状态为 `failed`。在 W 中，L2173 和 L2184 以 A 为会话标识，分别声明工具和报告进行中。L2188 以 B 为标识，报告同一个工具失败。[后台通知处理](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L6003-L6023)允许采用 SDK 给出的会话标识发送后续状态。先按两份原生记录确认任务关系，再解释 W 中的标识变化，才能同时保留工具接收任务的回执与后台失败的结果。

## 第十一章　Codex 适配器

### 线程与轮次

UED 选择 Codex 时，窗口仍使用 ACP。安装目录 `resources/codex-acp/dist/` 下的适配器在另一侧[启动 `codex app-server`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexJsonRpcConnection.ts#L15-L33)，通过子进程的标准输入输出与它交换消息。两条连接各自分配请求号。例如，窗口发给适配器的第 3 号请求和适配器发给 App Server 的第 3 号请求，单凭数字相同无法配对。

[OpenAI 的 App Server 协议](https://developers.openai.com/codex/app-server/)把持续保存的对话称为线程（Thread）。线程内的一段工作称为轮次（Turn）。一轮里可以先有用户输入，再出现一条助手消息、几次命令执行和一次文件变更。每个这样的工作单元称为条目（Item）。Codex 在本机把运行历史写入称为 Rollout 的文件，每行保存一条带有类别和负载的 JSON 记录。实时通知和持久化记录分别面向界面展示与历史保存，字段会有差别。

在随 UED 0.27.0 分发的 Codex 适配器中，外层会话与内层线程的常见关系如下。表中的方法来自该版本源码。某次历史访问走过的具体分支，还需要当次内层通信记录来确认。

| 窗口的 ACP 操作 | 适配器与 App Server 的交互 | 可以保留的依据 |
| --- | --- | --- |
| `session/list` | [`thread/list`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpClient.ts#L1435-L1458) 查询线程 | 返回项用线程 ID 作会话 ID，有路径时携带 `_meta.transcriptPath` |
| `session/new` | [`thread/start`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpClient.ts#L859-L883) 建立线程 | `response.thread.id` 成为对外的 `sessionId` |
| `session/load` | [恢复并读取历史](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpClient.ts#L686-L713)，再发送更新 | `thread/resume` 可以提供分页边界，旧格式也可整段读取 |
| `session/resume` | [重新取得可用的会话](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpServer.ts#L1181-L1195)，同步后台状态 | 已有会话可能复用，不要求整段推送历史 |
| `session/prompt` | [为新轮次准备输入](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpClient.ts#L1296-L1311)，常规路径使用 `turn/start` | `threadId` 对应外层会话，`clientUserMessageId` 可保留用户消息的标识 |
| `session/cancel` | 可用 [`turn/interrupt`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpClient.ts#L1476-L1489) 中断活动轮次 | 需要核对正在进行的轮次及后续停止原因 |

如果助手还在工作，用户又补充「也检查测试数据」，适配器可以把补充内容通过 [`turn/steer`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpServer.ts#L2098-L2116) 加入进行中的轮次。原轮次恰好已经结束时，则可另开一轮。因此统计外层提交次数时，以 `session/prompt` 请求为单位。统计 Codex 执行了多少轮，应到内层查轮次标识和相应的开始、完成或中止记录。

### 线程文件的核对

在 12 月 15 日的样本中，23 次 Codex 初始化均报告适配器版本 `2.1.1`。6 次 `session/new` 的结果均没有给出文件路径。81 份匹配成功的会话列表回复合计含 57 条会话项，全部带有 `_meta.transcriptPath`，按完整会话标识分组后有 19 组。新建时还没看到文件路径，后来可以在目录中找到它。

这次核对从 UED 的会话索引取出 27 个不同的 Codex 会话。两个没有路径，另 25 个可以在本机 Codex 会话目录中找到候选文件，其中 24 个已采用 `.zst` 压缩。压缩文件须先解压再读取 JSONL。对每份候选，依次核对记录中的文件名、Codex 线程表的 `rollout_path` 和文件首行的 `session_meta`。在这批文件中，可以用首行 `payload.id` 与 `payload.session_id` 同时检查身份。不同版本和分支文件的字段可能不同，遇到缺失或另有历史指针时要先查清字段含义。

其中 24 份通过核对。有一份虽然文件名和线程表都符合预期，内部两个标识却同时指向另一个线程。按内部标识再找到另一份文件，两份各有 640 行，解压后均为 2,144,164 字节，逐字节相等。这说明两个位置保存了相同内容，无法用它们替预期的会话补写历史。保留「未定位」和「内容身份冲突」两种结果，有助于区分查找失败与找到其他会话副本的情况。

### Codex 的发起方标记

Codex 在[写入会话元数据](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/recorder.rs#L962-L983)时分别保存 `originator` 和 `source`。12 月 17 日重新核对上述 24 份文件，首行 `session_meta` 的 `payload` 中出现了两组值。

| `originator` | `source` | 文件数 |
| --- | --- | ---: |
| `Codex Desktop` | `vscode` | 22 |
| `@agentclientprotocol/codex-acp` | `vscode` | 2 |

两组的 `source` 完全相同。要区分桌面应用和 ACP 适配器，需要再看 `originator`。UED 这一版的[初始化参数](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/acpClientService.ts#L219-L238)省略了 `clientInfo`。适配器向 App Server [登记客户端信息](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpClient.ts#L174-L189)时，因而使用自己的[软件包名](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/package.json#L2)。

其他编辑器也可能使用同名适配器。要确认具体宿主，可以回到 11 月 19 日那份 81 行的窗口日志。L21 是 UED 发出的 `session/new`，L22 返回了新会话标识。在两份带有适配器标记的文件中，有一份的线程标识与 L22 完全吻合。这为该线程由 UED 发起提供了直接依据。另一种常见操作 `session/list` 可以列出已由 Codex Desktop 创建的线程，仅凭一条列表记录无法确定创建入口。

### 消息分块

从一份 81 行的窗口日志取出 L34–63。这 30 条 `agent_message_chunk` 的 `messageId` 相同。适配器仓库中随协议生成的 [`AgentMessageDeltaNotification`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/app-server/v2/AgentMessageDeltaNotification.ts#L5) 给出了内层文本增量的类型，下面仅调整换行。

```typescript
export type AgentMessageDeltaNotification = {
  threadId: string,
  turnId: string,
  itemId: string,
  delta: string,
};
```

`threadId` 和 `turnId` 限定工作范围。`itemId` 指向正在生成的助手消息，`delta` 是这一次追加的文本。适配器接收 [`item/agentMessage/delta`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexEventHandler.ts#L602-L605) 后，把 [`delta` 和 `itemId`](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexEventHandler.ts#L809-L812) 分别放入外层的文本内容和[消息标识](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/ContentChunks.ts#L31-L45)。以下是为了演算而编写的三条 `params.update`，保留了分块边界处的空格。

```jsonl
{"sessionUpdate":"agent_message_chunk","messageId":"msg_demo_7","content":{"type":"text","text":"已检查 "}}
{"sessionUpdate":"agent_message_chunk","messageId":"msg_demo_7","content":{"type":"text","text":"3"}}
{"sessionUpdate":"agent_message_chunk","messageId":"msg_demo_7","content":{"type":"text","text":" 个关卡。"}}
```

在同一个文件、连接、会话和交互区间内，将同一消息的 `content.text` 按日志顺序直接拼接，得到 `已检查 3 个关卡。`。若逐块去掉空白，就会丢掉数字两侧的空格。把历史加载区间重复出现的同一标识也纳入拼接，还可能重复整段文字。

实测的 30 块文本可与一份 29 行、写入版本为 `0.159.1` 的 Codex 文件对照。窗口的消息标识既等于原生 L10 助手消息的标识，也等于 L11 的 `AgentMessage.id`。拼接结果与两处可见文本分别逐字相等。由此可以识别一条助手消息、两处原生记录和三十条 ACP 通知。分块数量本身不能给出模型请求数或生成的 Token 数。

### 命令与权限

同一份 81 行日志在 L29 发出请求，L78 收到 `cancelled`。期间有四次命令声明。按宿主出现顺序将它们记为甲、乙、丙、丁。先在 29 行文件中找 `function_call` 及其 `call_id`，再用相同的 `call_id` 找 `function_call_output`。最后单独查找记录命令执行过程的 `CommandExecution` 条目。

| 调用 | UED 声明及后续状态 | 权限请求与应答 | 原生调用及返回 | 同标识的命令条目 |
| --- | --- | --- | --- | --- |
| 甲 | L64 → L65 失败 | 未见 | L14 → L19 | L15，退出码 −1 |
| 乙 | L66 → L67 失败 | 未见 | L13 → L18 | L16，退出码 −1 |
| 丙 | L70 → L75 失败 | L71 → L74 取消 | L24 → L26 | 未见 |
| 丁 | L72 进行中，未见更新 | L73 → L79 允许一次 | L23 → L25 | 未见 |

原生声明的次序是乙、甲、丁、丙。若把窗口里第一个命令同原生第一个调用配对，四组都会接错。丙和丁的权限应答缺少可用的方法名，分别按反向请求号 0 和 1 找到唯一待决请求。丁的应答在外层取消结果之后才记入日志。可以确认该权限选项被选中，尚无法确认后端实际采用了它。

这四个 `toolCallId` 在该文件中恰好都命中模型声明的 `call_id`。适配器的[命令通知](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/tool-calls/reporters/CommandReporter.ts#L166-L182)使用执行条目的 `item.id`。要判断两种标识是否相同，必须逐组验证。扩大到 24 份身份已核实的原生文件，共有 8,233 个 `CommandExecution` 条目。逐文件与其中的模型调用标识比较，只有表中的甲和乙相同。适配器处理文件编辑时还会使用另一类条目的标识，这会直接影响文件变更的统计。

## 第十二章　文件变更

### 会话更改视图

在会话编辑器的标题栏菜单中选择「显示会话更改」，UED 会在主侧边栏列出与当前会话有关的文件。按列表查看，适合依次审阅少量文件。按目录树查看，更容易辨认分布在不同关卡中的同名文件。单击普通修改项可以预览差异，双击可把它固定为独立标签页。新增文件没有旧版本，可以直接打开源文件。这些操作见 0.27.0 的[改动审阅说明](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/reviewing-changes.md)与[会话更改手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/git/session-changes.md)。

会话更改按会话组织，源代码管理视图则按版本库组织。同一工作目录内，用户手工调整了两个文件，助手又修改了其中一个文件，Git 可以看到两者相对于版本库的变化。要研究助手参与了哪些修改，还需要看 UED 收到的工具报告和文件系统通知。文件里可能已经混有会话开始以前的改动。

### 工具报告与文件监听

UED 0.27.0 有两条收集路径。第一条接收 ACP 的工具声明或更新，从里面提取变更描述。第二条在会话工作期间观察本机文件系统的变化。文件项的 `origin` 字段记录这两种来源。

| `origin` | 变更依据 | 可用于复核的材料 |
| --- | --- | --- |
| `agent` | UED 收到了可解析的工具变更报告 | 调用标识、文件路径、创建标志、补丁 |
| `watched` | 运行期间，编辑器监听到相关文件发生变化 | 发生变化的路径、可能关联的会话、能取得的旧版本 |

使用终端脚本改文件时，脚本可能只返回退出状态，工具报告没有逐文件的编辑内容。此时文件监听可以补充线索。「推测」徽标提醒读者，保存文件的人也可能是正在编辑的用户。

[文件监听逻辑](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/contributions/SessionWatchedChangesContribution.ts#L126-L173)在事件到达时收集运行中的会话，包括等待用户选择及仍有后台任务的情形。它在短时间内按路径合并通知，一个路径可以关联多个会话。构建里设置的合并等待时间为 1.5 秒，每批最多收集 50 个不同路径，后续还会处理忽略规则与二进制文件。实测 2,298 个 `watched` 项经 Windows 路径规范化后有 2,216 个路径，其中 82 个出现在多个会话中。仅凭这组统计无法判定它们各自源于一次还是多次保存。

[工具报告的入口](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSession.ts#L3945-L3954)同时接收 `tool_call` 与 `tool_call_update`，因而一条未带 `status` 的更新也可能是补丁的唯一出处。[提取过程](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionUpdateMeta.ts#L366-L455)对两种常见数据分别处理。

1. 有 `_meta.claudeCode` 时，检查 `Edit` 或 `Write` 的 `toolResponse`。`filePath` 给出目标，`structuredPatch` 给出差异，`originalFile` 可能带有编辑前的文本。创建文件允许补丁数组为空。普通 `Edit` 返回的 `originalFile=null` 单独不能证明新建。这里缺少有效结果时，不把执行前的差异预览当作写入报告。
2. 没有上述 Claude 元数据时，检查 `content` 数组中的 [ACP 差异块](https://agentclientprotocol.com/protocol/v1/tool-calls)。`path` 指向文件，`oldText` 和 `newText` 给出一对文本。旧文本缺失或为 `null` 时，当前提取路径按创建处理。一个工具可以提供多个差异块。

这些报告也可以出现在历史加载期间，且入口没有统一要求 `completed`。据此能够核对窗口收到的编辑描述。要确认文件最终保留了哪些内容，还得比较相应版本的文件。

### 文件项、批次与片段

**文件项**表示某一会话中跟踪的一个路径。**批次**（Batch）把同一次工具报告在这个文件上的差异放在一起。批次里的**差异片段**（Hunk）指出一段旧文本及相应的新文本。一次调用可以修改多个文件，一个文件可以经历多次调用，一个批次也可以在同一文件里修改多个不相邻的区域。

设某次调用同时修改两份关卡说明，随后另一次调用只修正了第一份说明的术语。按会话查，会得到两个调用标识。按文件查，第一份有两个批次，第二份有一个批次，合计三个。若同一文件项再次收到相同 `toolCallId` 的报告，0.27.0 的[跟踪器](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L1325-L1334)会在原位置替换该批次。不同文件上拥有同一标识的两个批次则各自保留。

文件项还可以保存**基线**（Baseline），即供差异视图比较的旧内容。`baselineSource` 为 `reported`，表示旧内容或创建信息来自报告。值为 `git` 时，通常是监听路径通过源代码管理提供方取得了旧版本。[跟踪器接收报告](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L1287-L1323)后会把文件来源更新为 `agent`，已经保存的文本基线通常继续沿用。12 月 15 日的 239 个 `agent` 项中，有 7 个仍持有来自 Git 的基线。文件来源和基线来源可以不同。

### 清单与索引

会话变更保存在用户数据目录的 `session-changes` 下。按[存储服务选择范围的规则](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/sessionChangesStoreMainService.ts#L1070-L1081)，有工作区时使用该工作区标识，无工作区时使用 `global`。范围目录中的 `manifest.json` 是清单。`manifest.sessions[]` 列出会话标识 `sessionId`、大小字段 `bytes` 及可选的 `version`。清单自己的 `manifest.schemaVersion` 在样本中为 1。[重建清单时](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/sessionChangesStoreMainService.ts#L281-L326)，分片布局会累计索引与分片的文件大小，旧式单文件可能使用序列化后的长度估算。比较大小前应先核实来源。

令 `H(x)` 表示先对字符串 `x` 的 UTF-8 字节计算 SHA-256，再取十六进制摘要开头 32 个字符。UED 用[相同的计算](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/sessionChangesStoreMainService.ts#L857-L859)分别为会话和文件生成[存储路径](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/sessionChangesStoreMainService.ts#L454-L472)。从一条清单记录出发，可以按下表辨认两种布局。

| 相对于范围目录的位置 | 读取接口中的格式 | 内部版本 | 主要内容 |
| --- | --- | --- | --- |
| `sessions/<H(sessionId)>/index.json` | `v2` | `data.schemaVersion=2` | 文件项索引，批次和文本基线保存在独立文件中 |
| `sessions/<H(sessionId)>.json` | `v1` | `data.schemaVersion=3` | 文件项、`batches` 数组和可用的旧文本保存在同一文件中 |

[读取顺序](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/main/services/storage/sessionChangesStoreMainService.ts#L494-L513)是先查分片索引，仅在索引不存在时再查单文件。遇到索引格式损坏或 `data.sessionId` 不符，读取过程会报告错误。清单条目的 `version` 记录该项的版本，主进程接口的 `format` 标识存储布局，内部数据的 `schemaVersion` 标识负载结构。数值 3 大于 2，不能据此给两类历史文件排出先后次序。

### 分片定位

分片布局把文件项的主要属性放在 `data.files[]` 中。下面节选 [`SessionChangesIndexEntry` 的字段](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/shared/ipc/sessionChangesStoreService.ts#L92-L112)，保留与文件定位和来源有关的部分。

```typescript
export interface SessionChangesIndexEntry {
  readonly key: string
  readonly path: string
  readonly batchCount: number
  readonly origin: 'agent' | 'watched'
  readonly gen: string
  // 其余可选字段从略
}
```

`path` 用于识别文件，`key` 是 UED 保存的路径比较键，`gen` 是这一版批次数据的代次。[当前实现](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L539-L543)取随机 UUID 去掉短横线后的前八个十六进制字符作前缀，再[附上以 36 为基数表示的递增计数](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L1558-L1561)。分片名由 `H(key)` 与代次拼成。计算摘要时要使用索引中未经改动的 `key`。只有在跨来源比较路径时，才按平台规则统一分隔符、路径段和大小写。

以 A 的第 4 个文件项为例。实测这份索引有 4 个文件项、10 个批次。下面保留 `data.files[3]` 的结构、计数和标志，替换真实路径与代次。

```json
{
  "key": "d:/work/atlas/levels/forest.md",
  "path": "D:/work/atlas/levels/forest.md",
  "batchCount": 6,
  "origin": "agent",
  "gen": "a001a44b8",
  "baseline": "null",
  "baselineSource": "reported",
  "created": true
}
```

以下 Python 代码只计算路径，不读取会话。给定 A 的匿名标识、文件项的 `key` 和 `gen`，就能定位相对于范围目录的批次文件。

```python
from hashlib import sha256

def prefix(value):
    return sha256(value.encode("utf-8")).hexdigest()[:32]

session_id = "123e4567-e89b-42d3-a456-426614174100"
key = "d:/work/atlas/levels/forest.md"
gen = "a001a44b8"
directory = f"sessions/{prefix(session_id)}"
print(f"{directory}/index.json")
print(f"{directory}/files/{prefix(key)}.{gen}.json")
```

```text
sessions/ce0b7be84645b3bfd78c32eb00c8d4bc/index.json
sessions/ce0b7be84645b3bfd78c32eb00c8d4bc/files/572d2d58aa12182949a68b1cbf5a3914.a001a44b8.json
```

批次文件中读取 `data.batches`。本例的数组长度为 6，与索引的 `batchCount` 相符。`batches[0]` 带有 `created=true` 和空的 `hunks`，随后五个批次各有一个片段。要在原生历史中查找它们，需结合 A → B 的初始化区间。对应的首次 `Write` 在 B L638，结果在 L642。其余五次 `Edit` 依次在 B L736、L739、L742、L772、L775。

这里 `"null"` 是一个字符串标记。[分片索引的写入代码](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L394-L413)另用 `"text"` 表示有文本基线，按 `baselines/<H(key)>.<baselineGen>.json` 取该文件的 `data` 字符串。`baselineGen` 有自己的代次，不能直接沿用 `gen`。旧式单文件中则可以直接保存旧文本或 JSON 的 `null`。在 12 月 15 日的样本里，88 个 `agent` 项有空基线和明确的创建标志。另有 1,313 个 `watched` 项的基线也为空，却缺少这样的来源依据。使用空基线判定创建时必须一并检查文件来源和创建标志。

### 变更的归属

12 月 15 日共核对 5 份清单、22 个会话。20 份分片索引有 2,447 个文件项，2 份单文件有 90 个文件项。2,537 项里有 2,298 个 `watched` 项未带批次，其余 239 个文件项保留 972 个批次。以下按变更来源分组，调用键由完整会话标识和 `toolCallId` 组成。

| 归属依据 | 文件项 | 批次 | 调用键 | 差异片段 |
| --- | ---: | ---: | ---: | ---: |
| Claude Code 同会话、同调用、同路径 | 205 | 928 | 928 | 921 |
| Claude Code 会话 A 的报告与 B 的原生调用 | 1 | 6 | 6 | 5 |
| Explore 结果，有明确的派发引用 | 20 | 20 | 20 | 20 |
| Explore 结果，只有跨文件印证 | 11 | 11 | 11 | 11 |
| Codex 文件变更条目 | 2 | 7 | 4 | 7 |
| 合计 | 239 | 972 | 969 | 964 |

Explore 负责调查任务。随附的 Claude Code 适配器在[子代理停止时](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/tools.ts#L1011-L1106)可以把最后的助手文本整理成工作目录中 `.claude/explore-results/` 下的 Markdown 文档。适配器随后发送一个已经完成的编辑声明，名称为 `Write`。如果知道父派发标识，还会在 `_meta["_universe/exploreResultOf"]` 中保留引用。

这批 31 份结果文档都有创建标志，也都能用代理标识找到相应的子文件和派发元数据。其中 20 份有直接引用。另 11 份的文件名、父子关系和新增文本与子代理结果相符，留存日志中却没有相应的声明。二者需要分开报告。把 31 份结果文档都计为模型主动发出的 `Write` 会多算调用。

12 月 17 日再次按清单计算路径时，读到 21 份分片索引和 2 份单文件。分片索引的 2,455 个文件项均能定位到批次文件，1,089 个标有文本基线的项均能找到基线分片。分片与单文件分别保留 939 和 38 个批次，逐项都与 `batchCount` 相符。目录持续变化，这次核对的 977 个批次属于另一观察时间，不能直接从两次总数之差推断期间执行了几次编辑。

## 第十三章　差异与撤销

### 差异片段的坐标

一个差异片段描述旧文件的一段内容及其在新文件中的对应范围。下面是 UED 0.27.0 的 [`DiffHunk` 类型](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionDiffReconstruct.ts#L22-L29)，略去注释。

```typescript
export interface DiffHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly lines: readonly string[]
}
```

`oldStart` 和 `newStart` 分别给出旧侧与新侧的起点。对于常见的文本替换，文件首行按 1 计。`oldLines` 和 `newLines` 是这段范围在两侧各占的行数。`lines` 把两个版本合在一个数组里。每行第一个字符是标记，空格表示两侧共有的上下文，减号表示只在旧侧出现，加号表示只在新侧出现。

下面的独立练习把关卡中的等待时间从 3 秒改为 5 秒，又新增了一条重试设置。文件前两行不在这个片段中。

```json
{
  "oldStart": 3,
  "oldLines": 3,
  "newStart": 3,
  "newLines": 4,
  "lines": [
    " [gate]",
    "-wait = 3",
    "+wait = 5",
    "+retry = 1",
    " enabled = true"
  ]
}
```

按照数组顺序，取空格和减号开头的行，去掉每行第一个字符，就得到旧侧三行。取空格和加号开头的行，同样去掉标记，得到新侧四行。下面两列分别恢复了文件中的实际位置。

| 旧侧 | 新侧 |
| --- | --- |
| L3 `[gate]` | L3 `[gate]` |
| L4 `wait = 3` | L4 `wait = 5` |
| | L5 `retry = 1` |
| L5 `enabled = true` | L6 `enabled = true` |

数组有五项，两侧行数之和却是七，差额来自两条共享的上下文。复核上一章的 972 个批次，其中 57 个创建批次没有片段，876 个批次各有一个片段，另有 39 个批次含多个片段。空数组与缺少 `hunks` 字段应分开处理。

### Codex 的多文件变更

在一份 154 行的 Codex 原生文件中，L94 的 `event_msg` 保存了一个 `item_completed` 事件。`payload.item` 是一条 `FileChange`，`changes` 中列有两条路径。用 `payload.item.id` 回查 UED，两个文件中各有一个批次与它相符。用同一标识查找原生的模型 `call_id`，一处也没有找到。

这个会话的 UED 索引有五个文件项，只有前两个带批次。按文件分别编号，`[0][1]` 代表 `files[0]` 对应分片中的 `batches[1]`。同一事件内的文件顺序按表中下标排列。

| 原生行 | UED 文件项与批次 | 各文件原生补丁的段数 | 各批次中的片段数 |
| --- | --- | --- | --- |
| L35 | `[0][0]`、`[1][0]` | 2、2 | 1、1 |
| L94 | `[0][1]`、`[1][1]` | 5、1 | 1、1 |
| L112 | `[0][2]` | 1 | 1 |
| L135 | `[0][3]`、`[1][2]` | 1、1 | 1、1 |

四个原生事件对应七个文件批次。先核对事件标识，再在该事件内比较路径。七组路径原字符串均不同，按 Windows 路径规则统一后都能在各自事件中唯一匹配。路径字符串的处理不解析符号链接，不能脱离这次事件单独证明文件身份。

### 补丁的转换

原生 `unified_diff` 中，每段差异由带 `@@` 的范围行引出。[Codex 适配器的文本转换](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/tool-calls/reporters/FileChangeReporter.ts#L107-L159)可以为每段分别生成一对 `oldText` 和 `newText`。上下文行进入两侧，标有文件结尾没有换行的行需要单独处理。适配器还支持协商传送 Git 补丁。这里选取文本对路径进行复算。

[UED 的文本对转换](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionUpdateMeta.ts#L459-L480)把收到的两段文本各自按换行符拆开，将旧侧每一行标为删除，新侧每一行标为新增，两个起点都设为 1。若旧文本为 `"a\nb\n"`，拆开后是 `["a","b",""]`，末尾的空字符串会参与计数。这里的第 1 行只表示所收文本的开头，原文件中的这一段可能从第 80 行才开始。

将表中的 13 个原生片段全部转换，逐个比较四个坐标和 `lines` 的每一项。七个宿主批次各自唯一匹配到所属补丁的末段，其中真正有多个片段可供区分的是 L35 的两个文件和 L94 的第一个文件。L94 的第一个文件命中第 5 段，转换后旧侧五行、新侧八行。再核对两份文本基线，它们分别等于 L35 两个文件的第一段旧文本，均与末段旧文本不同。

这一结果与跟踪器保留最早基线、同文件同标识的后到批次覆盖先到批次的行为相符。样本的原生日期是 11 月 17 日，现存窗口协议日志从 11 月 18 日才开始。实际协商的格式与编辑器收到的片段数均缺少当时的日志印证。复算解释了已保存的文本，无法据此确定整个补丁的实际写入范围。

### 当前差异与历史批次

在普通文件上打开差异视图，UED 读取当前文件内容，优先同已保存的基线比较。缺少基线而仍有批次时，[构造差异的过程](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L2257-L2281)会尝试从当前文本倒推。若文件已被手工恢复到原样，列表里可能看不到任何差异，历史批次却仍然存在。反过来，基线取自 Git 时，会话前已有的未提交改动也可能出现在比较结果里。

留存范围也会影响比较。0.27.0 跟踪器的[默认上限](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L188-L199)包括单份基线、单会话、所有会话三档，分别为 4、8、32 乘以 1,048,576，最多跟踪 20 个会话。[估算函数](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L215-L218)使用 `JSON.stringify` 后的字符串长度，[累计对象](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L365-L369)为基线和批次。这里统计 UTF-16 码元，实际写出的文件字节数还会受编码和外层结构影响。这些限制针对跟踪器所管理的状态，跨工作区汇总时可以超过 20 个。若一个会话积累的批次超限，跟踪器可[清空批次数组并保留基线与计数](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L1336-L1356)。若留下的基线仍然超限，跟踪器会清除该会话的变更状态。只丢失批次时仍可能看到差异，却缺少倒推每一步所需的材料。读取索引时同时核对 `batchCount`、实际批次数组长度和 `acpSessionChanges.log` 中的保留警告，可以辨认这种缺口。

### 会话回退

「会话更改」视图负责审阅。要把工作退回到某次输入之前，UED 在用户消息旁提供「回退到此处」。这条消息称为回退的**锚点**。根据[会话管理手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/managing-sessions.md)，回退会截断对话，并把锚点消息的文本放回输入框。涉及文件时，可以选择「保留修改并回退」「撤销修改并回退」或取消。截断的对话无法直接复原，学习解析时只需核对已有记录。

文件恢复的分工取决于初始化响应中的 `agentCapabilities._meta["universe-editor/capabilities"].rewind.filesRolledBackByAgent`。在 12 月 15 日的样本里，52 次 Claude Code 握手该值均为真，23 次 Codex 握手均为假。下面说明 0.27.0 公开代码中的处理路径。这些握手能证明能力声明，样本没有验证实际撤销的成效。

- **Claude Code** 的[回退流程](https://github.com/lovebirdsx/claude-agent-acp/blob/0799dab84d2e45aedc3f9034296039df6f54fa7e/src/acp-agent.ts#L8910-L8956)用用户消息 UUID 向 SDK 查询文件检查点。预览时使用 `dryRun`。如果选择恢复文件，先由 `rewindFiles` 尝试恢复。若返回无法回退，流程会停止。继续时，适配器处理对话截断、重建查询并重新展示缩短后的历史。
- **Codex** 的[会话回退](https://github.com/lovebirdsx/codex-acp/blob/cb501b24fa3c2558c72c5408d87de6bae6befa35/src/CodexAcpClient.ts#L821-L842)先找到用户消息所对应的轮次，通过 `thread/revert` 指定 `beforeTurnId`。[UED 的客户端流程](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSession.ts#L2918-L2989)在清空时间线之前先收集锚点之后的工具标识。选择撤销文件时，编辑器先尝试用本地批次恢复文件，随后才请求适配器回退对话。应分别核对文件变化和对话变化。

### 反向应用

以 L94 之前的状态为目标，假定锚点之后需要撤销 L94、L112、L135 三个事件，L35 的修改需要保留。对第一个文件，先处理 `[0][3]`，再处理 `[0][2]` 和 `[0][1]`。对第二个文件，先处理 `[1][2]`，再处理 `[1][1]`。这样一共处理五个文件批次。把两个文件直接重置到整场会话的初始基线，会把 L35 的工作也一起抹去。

[反向应用算法](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionDiffReconstruct.ts#L105-L162)在每个文件内从最新批次开始，同一批次按 `newStart` 从大到小处理，避免先恢复上方内容而挪动下方坐标。以本章的等待时间练习为例，先从当前第 3 行读出四行，与新侧逐行比较。相同时替换成旧侧三行，`wait` 恢复为 3，新增的 `retry` 行消失。

如果原位置不符，算法会尝试在全文寻找第一处相同的新侧文本。存在多处相同文本时，第一处未必就是原编辑位置。新侧没有行时，算法另按坐标检查能否插入旧内容。找不到合适位置的片段会被跳过，[文件恢复流程](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/sessionChangeTracker.ts#L1848-L1891)也可能跳过无法读取、超过大小限制或并非常规文件的路径。只剩末段的批次只能提供这一段的反向操作。确认对话已经回退之后，仍须逐个检查文件内容，才能确认实际恢复的范围。

## 第十四章　用量与耗时

### 上下文窗口

模型处理文字时，先把文字切分成叫作词元（Token）的单位。一次处理能够容纳的词元数量有限，这个容量称为上下文窗口。对话、工具定义、读过的文件和工具结果都可能占据空间。UED 输入区的圆环展示当前窗口的占用情况。[模型选择与花费手册](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/docs/user/zh-CN/ai-agent/models-and-cost.md)还分别介绍了会话费用和账户额度。

在关卡编辑中，助手第一次读入整份说明，上下文随之增长。第二次调用只改变一行，却可能再次用到前面读过的许多内容。把本次请求需要处理的内容、已经占用的窗口空间和迄今处理过的全部词元分开，就能解释同一界面里数量级相差很大的数字。

UED 的[用量类型](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionModel.ts#L593-L622)如下，省去注释。`AcpUsage` 表示一个时点的用量，`AcpModelCost` 表示其中一个模型的明细。

```typescript
export interface AcpModelCost {
  readonly model: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheCreateTokens: number
  readonly costUSD?: number
}

export interface AcpUsage {
  readonly used: number
  readonly size: number
  readonly cost?: { readonly amount: number; readonly currency: string }
  readonly models?: readonly AcpModelCost[]
  readonly costEstimated?: boolean
}
```

`used` 表示当前已占用的词元数，`size` 表示容量。只有在两个数属于同一份有效快照且 `size > 0` 时，才用 `used / size` 表示占用率。模型明细则包含输入、输出、从缓存读取以及为后续使用建立缓存的计数。不同后端是否已把命中缓存的部分计入输入，需要按其定义换算。

### 更新与快照

窗口 W 的 L3757 位于编辑工具的两次更新之间。它的具体类别为 `usage_update`。下面取其用量字段，外层会话标识已替换，省去模型明细。

```json
{
  "sessionId": "123e4567-e89b-42d3-a456-426614174100",
  "update": {
    "sessionUpdate": "usage_update",
    "used": 79323,
    "size": 200000
  }
}
```

该时点的占用率为 `79,323 ÷ 200,000 ≈ 39.66%`。同一条通知另含 `update._meta["_universe/modelBreakdown"]`。这个带斜杠的键保存两个模型的累计明细。下表按模型标识对齐，取其中同一个模型，四个时点的容量都是 200,000。

| W 行号 | 窗口占用 `used` | 输入 | 输出 | 缓存读取 | 缓存创建 |
| --- | ---: | ---: | ---: | ---: | ---: |
| L3752 | 0 | 38,829 | 70,513 | 4,677,436 | 357,138 |
| L3757 | 79,323 | 38,849 | 70,979 | 4,754,639 | 358,772 |
| L3760 | 0 | 38,849 | 70,979 | 4,754,639 | 358,772 |
| L3765 | 79,694 | 38,869 | 71,540 | 4,833,476 | 359,048 |

由 L3752 到 L3757，这个模型的输入计数增加 20，输出增加 466，缓存读取增加 77,203，缓存创建增加 1,634。这些差值描述两次报告之间累计值的变化。同一时间区间里还可能有其他工作，因此不能把四个差值全部归给附近的编辑工具。

L3757 与 L3760 的两份模型明细逐项相同，窗口占用却从 79,323 变成 0。此处可保留「报告值为零」和「累计明细没有变化」两项观察。单凭这个零还不能确定上下文已经清空。若把这两行的模型计数相加，同一笔历史用量会被计入两次。

### 上下文压缩

上下文接近容量时，后端可以将较早的内容整理成更短的表示，使后续请求仍有空间处理新的输入。一次压缩可以改变模型下一次可见的内容，同时保留编辑器中先前展示过的消息。判断压缩至少要找到有关压缩的明确记录。

在 W 中，L2773 已将外层会话 A 与内层会话 B 对应起来。在这一段中，常规用量通知使用 A，压缩扩展通知携带 B。实际核对结果如下。

| W 行号 | 消息类别 | 会话标识 | 观察 |
| --- | --- | --- | --- |
| L3644 | `session/update` | A | `used = 171440`，容量 200,000 |
| L3647 | `_universe/compaction` | B | `phase = start` |
| L3650 | `_universe/compaction` | B | 同一个压缩标识，`phase = success` |
| L3652 | `session/update` | A | `used = 21118`，容量 200,000 |

先按同一压缩标识确认开始与成功，再借助这一段的内外会话映射，才有依据把两侧的报告放在一起观察。占用从约 85.72% 降到 10.56%。这两个时点相差 150,322 个词元，它描述观测到的窗口变化，不代表删除了相同数量的历史词元，也不能拿来冲减累计账目。

[压缩卡片的处理代码](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSession.ts#L4740-L4778)还会识别后端为表示压缩而提供的工具条目。Claude 路径可以用扩展消息维护压缩阶段，再从相关条目补充词元数据。Codex 路径可以由工具条目自身驱动卡片。若只统计每次收到的工具名称，很容易把同一次压缩的多种表示重复计数。

### 费用与额度

`cost.amount` 和 `cost.currency` 必须一起读。`models[].costUSD` 是按模型记录的美元金额，可能缺少。`costEstimated: true` 表示存在本地估算。检查一条金额时应同时记录时点、币种、适用的会话和是否估算。缺少价格的模型无法从一个空字段推出免费。

在 0.27.0 的[用量更新处理中](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSession.ts#L4252-L4341)，一份更新可以只报告窗口占用，也可以附带每种模型的累计明细。Codex 路径可根据最新的累计明细和费率[估算费用](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionCost.ts#L41-L80)。对于适用本地定价的其他模型，UED 还可以[重新计算分项金额](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionCost.ts#L105-L137)。例如某项输入量已包含缓存读取，按普通输入费率计算前要先扣除重复部分。

在没有重新估价、当前更新也没有金额的路径上，编辑器可以沿用上次已知的费用。因此界面上同时显示的窗口占用和金额，最后更新时间可能不同。历史项中的 `usage` 又会保留最近的快照。若先读目录再读协议日志，应把它们看作两次观察，不宜把恢复出来的金额加到轮次结果上。

会话费用属于一段工作。账户额度则和供应商、所在主机、账户及其有效时间范围有关。同一个账户中的多个会话可以看到相同的剩余额度。把这些数字相加既不能得到总预算，也不能推算某个工具的费用。

### 运行时间

从会话建立到最后使用的时间跨度、一次协议往返的等待时间和 UED 显示的累计运行时间有不同的起止点。[会话状态类型](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSessionModel.ts#L798-L808)把已累计的时长和本段的开始时间分开。[运行状态转换](https://github.com/lovebirdsx/universe-editor/blob/v0.27.0/apps/editor/src/renderer/services/acp/session/acpSession.ts#L3166-L3189)在进入 `running` 时记录起点，在结束一段运行时执行以下计算。

```typescript
const accumulated = this.accumulatedRunningMs.get() + (Date.now() - started)
this.accumulatedRunningMs.set(accumulated, undefined)
this.runningStartedAt.set(undefined, undefined)
```

假定 09:00:00 进入运行状态，09:00:20 停止。09:03:00 再次运行，到 09:03:45 停止。已完成的两段累计 `20,000 + 45,000 = 65,000` 毫秒，首尾跨度为 225,000 毫秒。第二段还在运行时，单看上一份已保存的累计值可能只读到 20,000。若同时有多个尚未结束的请求，运行状态可以保持为同一段，不能将所有重叠的往返时长直接相加。

这个计时量以应用的状态转换为准。权限等待发生在仍未结束的请求中时，还要检查状态是否离开了 `running`。服务器推理、工具执行、进程等待和人工决定各自占用多少时间，单凭累计数字无法进一步拆分。

## 第十五章　综合解析实例

### 从工作区到一次编辑

现在把窗口 W 的第 3,758 行放回原来的位置。它报告了一份补丁，没有 `status`。仅从这一行可以知道适配器交来了一份差异，尚不能确定这项工具何时完成、哪份后端会话保存了结果，或这段内容是否曾经重复展示。

先核对位置。`window.log` 中的工作区 URI 经散列后命中 `workspaces` 下的一份状态文件。在 12 月 17 日复核的状态中，这份文件有 13 个历史项，`entries[5]` 指向外层会话 A。A 的 `agentId` 为 `claude-code`，这项历史本身缺少 `transcriptPath`。因此接下来要从窗口记录独立寻找后端会话。此处的下标只用于定位该次读取的版本。

| 证据位置 | 读到的事实 | 用于下一步的关联 |
| --- | --- | --- |
| W L2771 | `session/prompt` 从宿主发出，编号 8，会话 A | 固定连接、方向、编号和外层会话 |
| W L2773 | `_claude/sdkMessage` 中 `system/init` 报告内层 B | 在本段中查找 B 的原生记录 |
| W L3753 | `tool_call` 声明 `Edit`，状态 `pending` | 保留调用标识，以下用 E 代表 |
| W L3754–3756 | 依次补充路径、待替换文字、完整编辑参数 | 比较工具参数中的路径和后续结果 |
| W L3757 | `usage_update`，占用 79,323 | 存入会话用量序列，跳过编辑状态更新 |
| W L3758 | `_meta.claudeCode.toolResponse.structuredPatch` 保存补丁 | 按调用 E 留下补丁和来源位置 |
| W L3759 | `status = completed`，含 `rawOutput` | 完成状态与上一行的补丁共同描述 E |
| W L3919 | 编号 8 的反向响应给出 `end_turn`，耗时 1,265,683 毫秒 | 结束这一次交互的观察区间 |

第 3,753 至 3,759 行共七行。筛掉用量更新后，六行属于同一项编辑，其中一次声明、五次更新。若只取最后一条，会读到 `completed`，却找不到前一条的结构化补丁。若按相邻七行一并归入工具，模型用量会混进工具结果。这里的 1,265,683 毫秒属于整个交互请求，也不能作为编辑耗时。

### 后端与本地批次

进入 B 的 793 行主文件。L736 的 `message.content[0]` 为 `tool_use`，其 `id` 与 E 相同，工具名为 `Edit`。L737 的 `message.content[0]` 为 `tool_result`，`tool_use_id` 也等于 E。L737 的 `sourceToolAssistantUUID` 指向 L736 的 `uuid`。文件内部的 `sessionId` 属于 B。因此这两行构成有原生记录可核对的一次调用和一次返回。

回到工作区的 `session-changes` 目录。查找清单时用外层 A。复核时 A 位于 `manifest.sessions[2]`，依会话标识算得的目录中有 `index.json`。`data.files[3]` 含六个批次，按 `key` 和 `gen` 进入对应分片，`data.batches[1].toolCallId` 等于 E。这里连续用了工作区、会话和文件三种不同的定位值。

| 来源 | 补丁数组的位置 | 旧侧 | 新侧 | 标记行数 |
| --- | --- | --- | --- | ---: |
| W L3758 的通知参数 | `update._meta.claudeCode.toolResponse.structuredPatch` | 起点 12，7 行 | 起点 12，7 行 | 8 |
| B L737 | `toolUseResult.structuredPatch` | 起点 12，7 行 | 起点 12，7 行 | 8 |
| A 的批次分片 | `data.batches[1].hunks` | 起点 12，7 行 | 起点 12，7 行 | 8 |

逐项比较坐标及 `lines` 的文字和顺序，三个数组完全相等。八条标记行中有六条共有上下文、一条删除、一条新增，因此旧侧和新侧各有七行。W 的 `originalFile` 只留下 `<string 19991 chars>`，B 的同名字段为 `null`。这些材料足以验证被报告的编辑片段，无法据此比较编辑前的整份文件。

综合起来，可以报告**一次 Edit、六条相关工具通知、一对原生调用与结果、一个对应变更批次**。三处相同的补丁可能都来自这一次工具返回。若要判断当前文件是否保留改动，还须另取有时间依据的文件版本进行比较。

### 独立练习

下面用一组小文件复现同样的核对步骤。练习另设外层会话 `4500` 和内层会话 `4501`，这四位数字只用来口头区分。所有关联都使用完整值。第一次展示来自一次交互，第二次展示来自历史加载。补丁放在没有状态的更新中，两次展示使用同一个工具标识。

在空目录中按以下名称保存四份 UTF-8 文本和一个 Python 程序。练习保留真实的日志头、嵌套关系和文件命名算法，只摘取用到的字段。原生会话只保留两行，分片只保留一个批次。窗口、会话目录和握手已知，便于集中练习从请求区间到原生文件、再到变更分片的过程。

```text
练习目录/
├── inspect_ued.py
├── acpProtocol.log
├── 123e4567-e89b-42d3-a456-426614174501.jsonl
└── sessions/
    └── 9f27804cf3768e585f87f1b30f018c25/
        ├── index.json
        └── files/
            └── 572d2d58aa12182949a68b1cbf5a3914.a001a44b9.json
```

第一份文件是 `acpProtocol.log`，共十一行。第 1 行和第 8 行都使用请求号 7。第 7 行已经结束前一次请求，后面还换了连接。两个会话标识的前 13 个字符碰巧相同，只有查看完整参数才能分辨。

```text
[09:01:00] [info] [renderer:1] [claude-code#b27a10] → Request 'session/prompt' (7) [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","prompt":[{"type":"text","text":"请把森林关卡中 HP 改成生命值。"}]}
[09:01:01] [info] [renderer:1] [claude-code#b27a10] ← Notification '_claude/sdkMessage' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","message":{"type":"system","subtype":"init","session_id":"123e4567-e89b-42d3-a456-426614174501"}}
[09:01:02] [info] [renderer:1] [claude-code#b27a10] ← Notification 'session/update' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","update":{"sessionUpdate":"tool_call","toolCallId":"toolu_leaf","name":"Edit","title":"编辑关卡说明","kind":"edit","status":"pending"}}
[09:01:03] [info] [renderer:1] [claude-code#b27a10] ← Notification 'session/update' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","update":{"sessionUpdate":"usage_update","used":2400,"size":200000}}
[09:01:04] [info] [renderer:1] [claude-code#b27a10] ← Notification 'session/update' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_leaf","_meta":{"claudeCode":{"toolName":"Edit","toolResponse":{"filePath":"D:\\work\\atlas\\levels\\forest.md","structuredPatch":[{"oldStart":9,"oldLines":1,"newStart":9,"newLines":1,"lines":["-HP 低于 10 时撤退。","+生命值低于 10 时撤退。"]}]}}}}}
[09:01:05] [info] [renderer:1] [claude-code#b27a10] ← Notification 'session/update' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_leaf","status":"completed"}}
[09:01:06] [info] [renderer:1] [claude-code#b27a10] ← Response 'session/prompt' (7) in 6000ms result={"stopReason":"end_turn"}
[09:10:00] [info] [renderer:1] [claude-code#c14b21] → Request 'session/load' (7) [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","cwd":"D:\\work\\atlas","mcpServers":[]}
[09:10:01] [info] [renderer:1] [claude-code#c14b21] ← Notification 'session/update' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","update":{"sessionUpdate":"tool_call","toolCallId":"toolu_leaf","name":"Edit","title":"编辑关卡说明","kind":"edit","status":"pending"}}
[09:10:01] [info] [renderer:1] [claude-code#c14b21] ← Notification 'session/update' [session=123e4567-e89b] params={"sessionId":"123e4567-e89b-42d3-a456-426614174500","update":{"sessionUpdate":"tool_call_update","toolCallId":"toolu_leaf","status":"completed"}}
[09:10:02] [info] [renderer:1] [claude-code#c14b21] ← Response 'session/load' (7) in 2000ms result={}
```

第二份文件是 `123e4567-e89b-42d3-a456-426614174501.jsonl`。第一行保留助手提出的编辑请求，第二行保留工具结果和结构化补丁。

```jsonl
{"sessionId":"123e4567-e89b-42d3-a456-426614174501","uuid":"72000000-0000-4000-8000-000000000001","type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Edit","id":"toolu_leaf","input":{"file_path":"D:\\work\\atlas\\levels\\forest.md","old_string":"HP 低于 10 时撤退。","new_string":"生命值低于 10 时撤退。"}}]}}
{"sessionId":"123e4567-e89b-42d3-a456-426614174501","uuid":"72000000-0000-4000-8000-000000000002","type":"user","sourceToolAssistantUUID":"72000000-0000-4000-8000-000000000001","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_leaf","content":"已更新。"}]},"toolUseResult":{"structuredPatch":[{"oldStart":9,"oldLines":1,"newStart":9,"newLines":1,"lines":["-HP 低于 10 时撤退。","+生命值低于 10 时撤退。"]}]}}
```

第三份文件是外层会话目录里的 `index.json`。文件项使用了路径比较键，程序会用原始的 `key` 生成分片文件名。

```json
{
  "data": {
    "schemaVersion": 2,
    "sessionId": "123e4567-e89b-42d3-a456-426614174500",
    "files": [{
      "key": "d:/work/atlas/levels/forest.md",
      "path": "D:/work/atlas/levels/forest.md",
      "origin": "agent",
      "gen": "a001a44b9",
      "batchCount": 1
    }]
  }
}
```

第四份文件是 `files/572d2d58aa12182949a68b1cbf5a3914.a001a44b9.json`。用 `toolCallId` 找到批次，再读 `hunks`。

```json
{
  "data": {
    "batches": [{
      "toolCallId": "toolu_leaf",
      "hunks": [{
        "oldStart": 9,
        "oldLines": 1,
        "newStart": 9,
        "newLines": 1,
        "lines": ["-HP 低于 10 时撤退。", "+生命值低于 10 时撤退。"]
      }]
    }]
  }
}
```

### 核对程序

把以下代码保存为 `inspect_ued.py`，在练习目录运行 `python inspect_ued.py`。示例使用 Python 3.12 标准库，限定在一份已知窗口日志、两个串行请求、一个工具与一份分片内。程序从合成输入中提取可核对的值，文件读取仅针对练习目录。若要处理任意长度的真实日志，还需要为每个方向维护未决请求，处理交错、日志轮转和丢失的端点。

```python
import hashlib
import json
from pathlib import Path, PureWindowsPath
import re
from uuid import UUID

root = Path(__file__).resolve().parent

def check(condition, message):
    if not condition:
        raise ValueError(message)

def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:32]

def read_data(path):
    return json.loads(path.read_text(encoding="utf-8"))["data"]

header = re.compile(
    r"\[claude-code#([0-9a-f]{6})\] (→|←) (Request|Notification|Response) "
    r"'([^']+)'(?: \((\d+)\))?.*? (params|result)=(.*)$"
)
frames = []
for line in (root / "acpProtocol.log").read_text(encoding="utf-8").splitlines():
    match = header.search(line)
    check(match, "日志头或正文缺失")
    handle, direction, kind, method, number, field, body = match.groups()
    frames.append((handle, direction, kind, method, number, field, json.loads(body)))

def interval(first, last, method):
    start, end = frames[first - 1], frames[last - 1]
    check(start[1:4] == ("→", "Request", method) and start[5] == "params", "请求不符")
    check(start[4] is not None and end[:6] == (
        start[0], "←", "Response", method, start[4], "result"
    ), "响应不符")
    sid = start[6]["sessionId"]
    observations = []
    for n in range(first + 1, last):
        handle, direction, kind, name, _, field, params = frames[n - 1]
        check((handle, direction, kind, field) ==
              (start[0], "←", "Notification", "params"), "区间内存在其他通信")
        check(params["sessionId"] == sid, "外层会话不同")
        if name == "session/update" and "toolCallId" in params["update"]:
            observations.append((n, params["update"]))
    return sid, observations

check(len(frames) == 11, "练习应有十一行")
outer, live = interval(1, 7, "session/prompt")
loaded, replay = interval(8, 11, "session/load")
check(loaded == outer and frames[6][6]["stopReason"] == "end_turn", "轮次或加载身份不符")
check(frames[1][3] == "_claude/sdkMessage", "缺少初始化通知")
init = frames[1][6]["message"]
check((init["type"], init["subtype"]) == ("system", "init"), "缺少初始化映射")
inner = str(UUID(init["session_id"]))

call = live[0][1]["toolCallId"]
for observations in (live, replay):
    events = [u for n, u in observations]
    check(events[0]["sessionUpdate"] == "tool_call" and events[0]["name"] == "Edit",
          "缺少编辑声明")
    check(all(u["toolCallId"] == call for u in events), "工具标识不同")
    check(all(u["sessionUpdate"] == "tool_call_update" for u in events[1:]),
          "意外出现第二次声明")
    states = [u["status"] for u in events if "status" in u]
    check(states == ["pending", "completed"], "状态序列不符")

reports = [u["_meta"]["claudeCode"]["toolResponse"] for _, u in live
           if "toolResponse" in u.get("_meta", {}).get("claudeCode", {})]
check(len(reports) == 1, "编辑补丁报告不唯一")
report = reports[0]
native = (root / f"{inner}.jsonl").read_text(encoding="utf-8").splitlines()
request, result = map(json.loads, native)
use = request["message"]["content"][0]
reply = result["message"]["content"][0]
check(request["sessionId"] == result["sessionId"] == inner, "原生会话不符")
check((use["type"], use["name"], reply["type"]) == ("tool_use", "Edit", "tool_result"),
      "原生块类型不符")
check(use["id"] == reply["tool_use_id"] == call, "原生调用不符")
check(request["uuid"] == result["sourceToolAssistantUUID"], "原生来源不符")

directory = root / "sessions" / digest(outer)
index = read_data(directory / "index.json")
check(index["sessionId"] == outer and index["schemaVersion"] == 2, "索引不符")
entry, = index["files"]
check(PureWindowsPath(entry["path"]) == PureWindowsPath(report["filePath"]) ==
      PureWindowsPath(use["input"]["file_path"]), "编辑路径不符")
check(re.fullmatch(r"[a-z0-9]+", entry["gen"]), "分片代次不符")
filename = f"{digest(entry['key'])}.{entry['gen']}.json"
batches = read_data(directory / "files" / filename)["batches"]
check(len(batches) == entry["batchCount"] == 1, "批次数不符")
batch = batches[0]
check(batch["toolCallId"] == call, "批次调用不符")
check(report["structuredPatch"] == result["toolUseResult"]["structuredPatch"]
      == batch["hunks"], "三处补丁不一致")
hunk, = batch["hunks"]
check(hunk["lines"] == ["-" + use["input"]["old_string"], "+" + use["input"]["new_string"]],
      "替换文字与补丁不符")
print("交互中的工具行", [n for n, _ in live])
print("加载中的工具行", [n for n, _ in replay])
print("外层与内层", outer[-4:], inner[-4:])
print("原生调用", call, "批次", len(batches), "片段", len(batch["hunks"]))
print("三处补丁一致", hunk["oldStart"], "→", hunk["newStart"])
```

### 复算结果

```text
交互中的工具行 [3, 5, 6]
加载中的工具行 [9, 10]
外层与内层 4500 4501
原生调用 toolu_leaf 批次 1 片段 1
三处补丁一致 9 → 9
```

第一行跳过了 L4 的用量报告。第二行的两个位置表明再次加载时也出现了工具声明和终态。第三行记录两套身份。最后两行把一次原生执行与一份变更批次、一个差异片段联系起来。旧第 9 行与新第 9 行的位置相同，行内的 HP 已替换为生命值。

还可以每次复制一份练习目录，只改动其中一处，观察核对在哪一步停止。

| 在练习副本中作的改动 | 程序报告 | 可以保留的判断 |
| --- | --- | --- |
| 把最后一行的请求号从 7 改为 8 | 响应不符 | 第一轮的声明仍在，第二组展示缺少能配对的结束响应 |
| 只改原生结果块的 `tool_use_id` | 原生调用不符 | 宿主报告了完成，但这一行无法作为对应的原生结果 |
| 只改 `index.json` 中的 `batchCount`，将 1 改成 2 | 批次数不符 | 目前只读到一个批次，需再核对索引和代次 |
| 只把分片新增行中的 10 改成 12 | 三处补丁不一致 | 调用标识相同，内容存在差异，需要逐份保留 |

实际阅读会话时，可以从任何一条线索开始。找到窗口后，先定位这次通信的范围。找到一次编辑后，核对当前区间内的会话身份与调用标识。找到一份补丁后，分别检查文件位置、坐标和文字。最终给出结论时，同时列出发生过的操作、再次展示的位置，以及尚缺哪一份记录才能确认的事实。
