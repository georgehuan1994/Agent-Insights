# Agent Insights

研究 Codex、Claude Code 等编程 Agent 在真实任务中的执行过程。通过本地会话、工具记录、编辑器日志和代码变更，追踪一次修改如何发生、有哪些验证、哪些信息仍然缺失。

**本地 Web 应用支持 Codex、Claude Code 和 Universe Editor（UED）。** 从原生会话回看执行，或从 UED 窗口核对权限、历史加载与文件变更。选中一条记录后，可在右侧查看它的来源和关联依据。Nano CLI 暂停产品开发，保留为研究用的可控环境。

[立项背景与路线](docs/project.md) · [Stage 0 跨产品调查](docs/stage-0/README.md) · [Stage 1 Codex 事件重建](docs/stage-1/README.md) · [Stage 2 Claude Code 事件重建](docs/stage-2/README.md) · [Stage 3 UED 与统一事件模型](docs/stage-3/README.md)

## 启动本地 Web 应用

在仓库根目录使用 Node.js 22.23.2 或更高版本和 pnpm。首次启动前安装依赖，之后运行 `pnpm dev` 即可。

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

浏览器打开 [Agent Insights](http://127.0.0.1:4317/)。保持服务运行，按 Ctrl+C 停止。若端口已有本应用在运行，可直接打开页面。Node 22 可能提示内置 SQLite 接口仍处于实验阶段。

1. **选择会话。** 在顶栏切换 [Codex](http://127.0.0.1:4317/#/sessions)、[Claude Code](http://127.0.0.1:4317/#/claude/sessions) 和 [UED](http://127.0.0.1:4317/#/ued/sessions)。左侧按工作目录分组，支持按名称、工作目录和线程 ID 搜索。两种产品都能独立查看子代理。Codex 支持已归档会话和物理分支选择。复制地址可在这台机器上重新打开当前会话。无指定地址时优先显示启动终端的 Codex 线程，其次选最近活动的主会话。
2. **对照原行。** 在中间选消息、工具或执行事件，右侧按需读取对应行。搜索 `C:19` 可直接打开文件 C 第 19 行关联的页签。Claude Code 支持 `A:38[2]`，表示 A 文件第 38 行的 `message.content[2]`，下标从 0 开始。只输入 `A:38` 可查看该行的全部可见条目。清空搜索后保留选中位置。窄屏通过顶栏按钮展开目录，点选条目后进入原始记录。
3. **继续阅读。** 前台每 15 秒更新列表，每 3 秒检查当前来源文件的元数据。有变化时点「有新记录，点击更新」，或点「刷新」立即重读。后台标签页暂停轮询。切换多个会话后，旧标签页若提示快照失效，点刷新即可恢复。

**Codex** 默认读取用户目录下的 `.codex`，也可在启动前设置 `CODEX_HOME`。只读打开 `state_5.sqlite`，结合 `session_index.jsonl` 及 `sessions`、`archived_sessions` 枚举文件。数据库无法读取时仍可按索引和文件名查看，部分分组、标题和父子关系可能缺失。已压缩文件在内存中解压。身份或历史边界不一致的会话会显示错误，不影响其他会话。

**Claude Code** 默认读取用户目录下的 `.claude/projects`，设置 `CLAUDE_CONFIG_DIR` 时读取该目录下的 `projects`。列表按文件修改时间排列，采样主文件头尾获取会话名称和初始工作目录。优先显示用户命名，其次为自动标题和首条人工提问。采样范围外的改名可能遗漏。主会话按直接输入分组，排队追加保留在轮内。点击「进入 S1」等按钮可查看子代理，点击返回可恢复原位置。异步工具的启动回执不代表子任务完成。

**UED** 在 Windows 默认读取 `%APPDATA%\Universe Editor`。也可将 `UED_HOME` 指向包含 `state.json`、`logs` 或 `session-changes` 的目录。无需启动编辑器。应用先展示历史入口和窗口，再由后台 Worker 按文件补充索引。要核对仅在日志中出现的会话，可先从「窗口」进入。

- **从窗口查执行。** 在 UED 中选择窗口，按交互、历史加载、权限或文件追踪筛选。搜索 `W1:10` 定位该快照里 W1 的第 10 行。进入对应宿主会话，可在右侧核对通知、原生声明与返回、文件批次和关联依据。窗口视图保留跨会话的通信顺序，文件批次在会话视图查看。
- **从原生查宿主。** 在有证据的 Codex 或 Claude Code 会话中查看「UED 关联」，通过条目右侧的页签切换来源，点击链接回到相应窗口或会话。原生执行状态独立保留。历史回填、后台结果和权限选择都可能与工具状态不同。
- **读懂来源。** W 标记窗口协议物理行，N 标记从宿主视图核对的原生文件，F 标记索引或分片。结构化记录显示原数组位置。日志显示经过遮盖的字段投影，长度提示无法还原原文。文件监听只能提示可能相关，补丁和基线不保证覆盖整个文件。应用不打开被跟踪的工作区文件，也不执行撤销。

需要在本机保存一个案例时，在会话地址的哈希路径末尾加 `?at=A:38[2]`，已有分支参数时加 `&at=C:19`。主文件和单独打开的子代理都从 A 编号。经父会话进入时子代理从 S1 编号。长期书签优先使用独立子代理的会话地址，以免关联文件变化后编号改变。UED 的 W、N、F 编号也仅在当前来源集合内有效，日志轮转后请核对实际文件路径。

服务只监听本机回环地址，限制同源访问。页面与脚本由本机提供，不上传数据，不将解析结果写入新数据库。三个入口共用至多三个内存快照，按产品、会话和来源隔离。原始文件不会因查看或刷新被改写。会话内容可能含敏感信息，请勿转发端口或分享含本机记录的截图和导出文件。

## 用自己的会话对照 JSONL

需要单文件离线副本时，使用 `pnpm codex:replay` 生成双栏回放页面。在 Codex 终端里运行时默认选取 `CODEX_THREAD_ID`，普通终端可以传入当前分支末端的文件路径。Web 应用无需这一步。

```powershell
pnpm install --frozen-lockfile
pnpm codex:replay
pnpm codex:replay "C:\path\to\rollout-….jsonl"
```

用浏览器打开命令输出的 `.local/stage-1/<物理文件 ID>/replay.html`。页面打包了全部脚本和数据，离线可用。默认定位到主分支最近已完成的一轮。当前轮仍在写入时，重新运行导出命令并刷新离线页面就能看到新增的记录。

- 左侧按轮次回看消息、工具调用和执行事件。点击轮次数可跳转，点击「来源文件」可查看各文件纳入的物理行范围。子代理有独立的时间线，可以返回原位置。
- 右侧在「消息 / 事件」或「调用 / 返回」之间切换。文件名旁的 L 编号是原文件行号，代码区边栏是格式化后的行号。明文文件支持通过 VS Code 打开原行。压缩文件的行号和字节偏移以解压后的数据为准。
- 按 `/` 搜索当前时间线的内容、ID、`L19` 或 `C:19`。用 ↑ 和 ↓ 查看相邻条目，清空搜索后保留当前选择。可以拖动两栏分隔线。

配对规则和遮盖范围见 [回放说明](docs/stage-1/README.md#本机双栏回放)。**页面含真实对话、文件路径、工具参数和输出，可能包含敏感信息。** 只在本机查看，不要上传或提交生成文件。仓库已忽略 `.local/`。

## 验证 Web 应用

运行 `pnpm test` 和 `pnpm check`。运行 `pnpm test:web` 可在本机无头 Chrome 或 Edge 中复核追加提示、保留页签与位置、快速切换、跨产品隔离、分块定位、UED 双向跳转、文件批次、历史筛选和浏览器历史。若浏览器安装在非默认位置，设置 `CHROME_PATH` 指向可执行文件。测试仅使用临时目录中的合成会话。

## 运行 Stage 1 研究程序

使用 Node.js 22.23.2 和 pnpm。在仓库根目录安装开发依赖后，测试与解析均可离线运行。默认不读取当前会话，批量研究范围和输出字段见 [Stage 1 复查入口](docs/stage-1/README.md)。

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm check
pnpm codex:study --sample
pnpm codex:study --c1
```

`--sample` 复核 Stage 0 的明文样本，`--c1` 回看一轮真实执行的匿名时间线。仅本机存在对应样本时可定位 C1，其他环境可用 `pnpm codex:study --timeline "<文件路径>"` 读取自己的 Codex rollout。使用 `--all` 将截止日期前的明文和压缩文件放在一起核对。不会恢复会话或执行历史命令。

## 运行 Stage 2 研究程序

```powershell
pnpm claude:study
pnpm claude:study --lines 304 38 42
```

第一条命令分别统计主会话和子代理，第二条在本次样本中唯一选中总行数为 304 的文件，输出 L38–42 的匿名关联关系。文件已经增长、没有对应样本或匹配多个文件时，按总行数选样会失败。详见 [Stage 2 协议与 Codex 对照](docs/stage-2/README.md) 和 [四个逐行案例](docs/stage-2/cases.md)。

## 从一个真实问题开始

**时间线上出现三次编辑，文件就被改了三次吗？** 一份 Claude Code 原生记录只有一对调用与结果，Universe Editor 却在一次正常交互和两次会话加载中展示了相同调用。用完整会话 ID 和调用 ID 找到对应的变更批次后，可以把一次编辑和两次历史回放分开。[查看这次编辑的三处记录](docs/stage-0/universe-editor.md)

## 研究目录

| 想了解的问题 | 研究记录 |
| --- | --- |
| 为什么从开发 CLI 转向分析现有 Agent？最终应用如何配合 IDE？ | [立项与产品方向](docs/project.md) |
| Codex 从磁盘到时间线经过哪些步骤？ | [Stage 1 总览与全量反例](docs/stage-1/README.md) · [持久化协议与并行命令](docs/stage-1/protocol.md) |
| 如何识别子线程继承、旧分支和压缩用量？ | [线程与分支](docs/stage-1/threads.md) · [上下文与用量](docs/stage-1/context.md) · [记录版本差异](docs/stage-1/variants.md) |
| 如何区分用户输入和工具回执？同一行的四个工具如何配对？ | [Stage 2 · Claude Code 协议与 Codex 对照](docs/stage-2/README.md) · [真实案例](docs/stage-2/cases.md) |
| UED 显示完成，为什么后台任务可能已经失败？变更批次对应几次编辑？ | [Stage 3 · UED 与统一事件模型](docs/stage-3/README.md) · [回放与状态分歧](docs/stage-3/universe.md) · [变更批次](docs/stage-3/changes.md) |
| UED 如何连接两种 Agent？能否通过插件接入？ | [插件提案与 Edit 实例](docs/stage-3/plugins.md) · [会话生命周期](docs/stage-3/ued-lifecycle.md) · [Codex 适配器](docs/stage-3/codex-adapter.md) · [Claude 适配器](docs/stage-3/claude-adapter.md) · [变更追踪](docs/stage-3/ued-tracking.md) |
| 跨产品比较时，什么可以统计，什么只能推测？ | [Stage 0 · 四个来源的证据边界](docs/stage-0/README.md) |
| 子线程是否带入父线程历史？模型调用如何关联到实际命令？ | [Codex](docs/stage-0/codex.md) |
| 并行工具乱序返回、异步子代理和上下文压缩如何还原？ | [Claude Code](docs/stage-0/claude-code.md) |
| 为什么三条顶层事件里能有 26 次工具调用？ | [Nano CLI](docs/stage-0/nano-cli.md) |
| 宿主能否回连后端会话、历史回放和文件补丁？ | [Universe Editor](docs/stage-0/universe-editor.md) |

## 复核 Stage 0 与后续记录

本次在 Windows 和 Node.js 22.23.2 下复核。具备相同产品和目录布局时，在仓库根目录运行以下命令，脚本会读取当前用户的本地记录，只输出聚合数量。无需安装依赖或配置模型。

```powershell
node docs/stage-0/verify-links.mjs
```

脚本只复核宿主和两种后端的交集。各产品单独的采样与复查方法见相应报告。会话会追加，日志会轮转，后续运行不一定得到相同数量。

后续研究按 `docs/stage-<编号>/` 归档，在这里添加入口。每次写明调查日期、版本、样本分母、关联依据、反例和待验证问题。仓库只保留脱敏结果、合成样本和复查方法，不加入本机原始会话、提示词、账户标识、代码补丁或凭据。
