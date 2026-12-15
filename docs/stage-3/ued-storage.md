# UED · 窗口已恢复，能确定会话也恢复了吗？

[Stage 3 总览](README.md) · [Stage 0 宿主调查](../stage-0/universe-editor.md)

**两个实际窗口给出相同反例。** 窗口记录了 `restoredState=true`，两个后端都报告 `hydrated`，随后活动会话恢复失败。回放时需要把窗口状态、会话目录加载、活动会话恢复和后端执行分开。

2026-12-15 18:09:31–18:09:42（UTC+8）复核 Windows 上的正式版 Universe Editor（UED）。安装目录以 `%LOCALAPPDATA%\Programs\Universe Editor` 为根，运行资料以 `%APPDATA%\Universe Editor` 为根。只统计安装版本、指定索引字段及启动、窗口、恢复与 ACP 初始化记录。未读取备份、账号存储、项目文件或密钥，未启动编辑器。12 月 15 日的 0.27.0 启动目录和对应工作区仍在变化。以下计数属于该次只读观察，各文件之间没有全局快照。

## 1. 先给版本找到各自的出处

安装入口 `Universe Editor.exe` 的文件版本已从 [Stage 0](../stage-0/universe-editor.md) 采样时的 0.26.0 变为 0.27.0。安装目录可见 `resources/claude-agent-acp` 和 `resources/codex-acp`。历史窗口使用哪个宿主版本，取同一启动目录 `startupPerf.log` 的 `cur` 字段。

`logs` 中有 20 个日期时间目录，其中 19 个有启动性能记录和窗口目录，日期从 11 月 18 日至 12 月 15 日。另 1 个缺少上述依据，未计入启动数。19 份启动性能日志各有一条记录，其中 3 条带 `postUpdate=true` 及 `prev`，分别对应下表各相邻版本的切换。

| 宿主运行版本 | 启动目录 | 窗口 | Claude Code 初始化响应 | Codex 初始化响应 |
| --- | ---: | ---: | ---: | ---: |
| 0.24.0 | 6 | 7 | 17 | 7 |
| 0.25.0 | 5 | 13 | 17 | 6 |
| 0.26.0 | 7 | 10 | 14 | 9 |
| 0.27.0 | 1 | 1 | 4 | 1 |
| 合计 | 19 | 31 | 52 | 23 |

在窗口的 `acpProtocol.log` 中只取 `initialize` 请求与响应。75 条请求、75 条响应的 `protocolVersion` 均为 1。按日志头后端分组，Claude Code 的 52 条响应均报告 `agentInfo.version = 0.85.1`，Codex 的 23 条均报告 `2.1.1`。这些值描述 ACP 对端的自报版本，不能代替宿主版本、原生会话写入端版本或持久化格式版本。初始化次数也不等于会话数。

## 2. 同一会话的两条索引，保留较新的那条会丢什么？

按包含点号的顶层键字面读取。全局 `state.json` 有 9 项。7 个 `workspaces/*.json` 中 6 个有会话索引，共 54 项，余下 1 个没有该键。

| 键 | 当前样本中的形态 | 可以还原的内容 |
| --- | --- | --- |
| `acp.sessionHistory` | `schemaVersion / entries[] / deleted[]`。全局和 5 个工作区为 v8，另 1 个为 v6，7 份 `deleted` 都为空 | 每处索引当时保留的会话属性，无法判断历史删除次数 |
| `acp.lastSessionCwd` | 上述 7 份均为 v1，内含 `cwd` | 54 个工作区条目中只有 8 个与本区字段逐字相等，统一路径分隔符后 54 个都相等。全局 9 项涉及 3 个目录 |
| `acp.activeSessionId` | 4 个工作区中为字符串，各自在同一索引唯一命中 | 其中 1 个在 6 项中按 `lastUsedAt` 降序排第 3，另有 2 个明确 `hasMessages=false`。活动选择与最近使用、已有消息均须分列 |
| `acp.chatScrollState` | 1 个工作区有 v1，`entries` 为 8 组键值对，值含 `scrollTop / stuck / updatedAt`，其中 3 个有 `anchor` | 4 个键在同区会话索引命中，另 4 个在全部 63 项中未命中。仅作界面位置线索，不能推断另有 4 次会话或用户已读到某行 |

实测中活动指针也会变化。含 11 项的工作区在本轮初查时存在 `acp.activeSessionId`，文件修改时间为 18:08:06 的后续版本中缺少此键，仍保留 11 项。该变化不能单独证明用户关闭了会话。

63 项的 `id` 与 `sessionIdOnAgent` 均相等。按后端 `agentId` 和 `sessionIdOnAgent` 分组，得到 57 个键，Claude Code 30 个、Codex 27 个。6 个重复键都属于 Claude Code，每个在全局、工作区各出现一次。各对的工作目录统一分隔符后相同，`createdAt` 和 `lastUsedAt` 却都不同。

**做一次合并对照。** 6 对中全局项都有 `usage` 和 `hasMessages=true`，都缺 `transcriptPath`。对应工作区项恰好相反。若每组只留 `lastUsedAt` 较大的一行，4 组留下全局项，2 组留下工作区项。

| 涵盖该字段的会话键数 | 保留全部来源，按键计一次 | 每键只留较新整行 |
| --- | ---: | ---: |
| 会话键总数 | 57 | 57 |
| `transcriptPath` | 47 | 43 |
| `usage` | 28 | 26 |
| `hasMessages` | 34 | 32 |

因此建议会话列表保留 57 个入口，详情仍能查看 63 条来源。为每个字段注明所在文件、索引范围与条目位置，时间冲突保留双方。缺少 `hasMessages` 的 29 项与明确为假的 6 项应分开。字段存在只说明可供核对，路径是否有效、用量能否相加均需另外验证。

## 3. 从一次启动追到一个窗口

按启动目录内 `window.log` 的 `createWindow start` 与 `createWindow created` 顺序配对。本次 31 对均无交错，均找到同号窗口目录。窗口号 1 在 19 个启动目录中重复，必须连同启动目录定位。同一窗口可以重复加载索引。

- 22 个窗口的工作区为文件 URI。将 URI 解码并统一 Windows 路径后，每个都能唯一对应一份工作区的 `acp.lastSessionCwd.cwd`，共覆盖 5 个工作区。这是目录线索，未证明工作区文件名的生成规则。其余 9 个窗口记录 `workspace=<none>`。
- 30 份 `acpSessionHistory.log` 共 44 条加载记录。21 个文件工作区窗口有 27 条 `WORKSPACE`，9 个无工作区窗口有 17 条 `GLOBAL`。14 个窗口各加载两次，其中 5 个前后条目数不同。缺日志的窗口不能补为加载 0 项。
- 23 份 `acpSessionRestore.log` 共 47 条记录。21 个窗口各有两个后端的 `hydrated`，共 42 条，其中 1 条报告 0 个会话。另有 2 条 `hydrate failed`、3 条 `tryRestoreActiveSession failed`。缺少失败行不足以认定恢复成功。

### 两个可复核窗口

按启动目录日期和宿主版本选取下列单窗口样本。各列行号分别指对应文件，从 1 开始。恢复顺序只取最后一列的文件内行序。

| 目录日期与版本 | `window.log` L1–2 | `acpSessionHistory.log` | `acpSessionRestore.log` |
| --- | --- | --- | --- |
| 11 月 24 日，0.24.0 | `restoredState=true` | L1–2 先后加载 8 项、2 项 | L1–2 两个后端各报告 3 项，L3 活动会话恢复失败 |
| 12 月 3 日，0.25.0 | `restoredState=true` | L1 加载 6 项 | L1–2 两个后端各报告 1 项，L3 活动会话恢复失败 |

三条活动恢复失败记录各含一个不同 UUID。表中两条都报告 `Unknown agent session id`。将标识与当前索引比对，各自在全局和工作区命中同一 Claude Code 会话键，但该键的工作目录与失败所在窗口的工作目录不同。另一个无工作区窗口的失败标识未命中任何索引项。错误行缺少后端名称，因此前两条仅保留候选关联，第三条只归到窗口。

**建议分别保存窗口、目录加载和恢复尝试。** 窗口保留启动目录、同次启动内的窗口号及工作目录。加载和恢复各自保留日志位置、范围与结果。条目数不能相加或相减来推断会话增删，今天的活动指针不能替历史窗口指定失败会话。
