# Universe Editor · 从宿主记录还原两种 Agent 的行为

[Stage 0 总览](README.md) · [跨来源复核脚本](verify-links.mjs)

**本机的 Universe Editor 同时接入了 Claude Code 和 Codex。** 它保存了独立的会话目录、ACP 通信日志和编辑批次。同一次编辑在原生记录里出现一次，在宿主协议里出现三次。按日志条数统计会把回放算作工作量。

调查日为 2026-12-14。安装目录下的 `Universe Editor.exe` 文件版本为 `0.26.0`。这是采集时的安装版本，不能倒推所有历史会话使用同一版本。下文简称编辑器为宿主，实际运行工具的 Agent 为后端。

## 1. 安装位置与写入位置

安装入口为 `%LOCALAPPDATA%\Programs\Universe Editor\`。其中 `resources\claude-agent-acp` 和 `resources\codex-acp` 表明安装包包含两个适配器。本机实际使用哪一个，要看下面的会话和协议记录。

运行数据根目录为 `%APPDATA%\Universe Editor\`。仅取正式版，不混入相邻的 Dev 目录。排除备份、浏览器缓存、网络存储、登录数据、AI 配置、剪贴板和项目文件。没有启动编辑器或连接后台服务。

| 相对位置 | 本机数量 | 可以核实的内容 |
| --- | ---: | --- |
| `state.json` 和 `workspaces/*.json` | 1 + 7 | 全局和 6 个工作区文件含 `acp.sessionHistory`，另 1 个缺此字段 |
| `logs/<启动目录>/<窗口>/acpProtocol.log` | 19 个启动目录，31 份日志 | 目录日期从 11 月 18 日至 12 月 14 日。日志记录方向、连接、方法、请求序号、参数或结果。单行通常只有时分秒 |
| `logs/<启动目录>/ai-debug.jsonl` | 14 份，217 条 | 按 `purpose` 分为下一处编辑建议 160、行内补全 37、会话标题 20。不能把它们当作主 Agent 的模型请求 |
| `session-changes/<范围>/manifest.json` | 5 份，19 个会话项 | 目录清单与会话变更文件的入口。以下把范围目录名当作不透明值 |

**为什么要保留多种来源？** 工作区列表会被重写或删减，通信日志会轮转，原生记录可能已压缩。会话索引的日期从 11 月 9 日起，早于现存协议日志。不能要求这些集合彼此完整覆盖。

## 2. 会话身份与文件指针

对包含点号的顶层键按字面读取，例如 `state["acp.sessionHistory"]`。其内层是 `schemaVersion / entries[] / deleted[]`，本机见到版本 6 和 8。全局 9 条，工作区共 50 条。按后端和会话 ID 合并后共 53 个，6 个在两个位置出现。保留各条的来源和可选字段差异。

| 字段 | 观察与使用约束 |
| --- | --- |
| `id / agentId / sessionIdOnAgent` | 59/59 项中宿主 ID 等于后端 ID。去重后 Claude Code 27 个、Codex 26 个。仍保留两个 ID，避免把相等当作协议规定 |
| `createdAt / lastUsedAt / cwd / title` | 可选择会话和定位工作区。标题与目录可能变化，不能用来唯一识别会话 |
| `transcriptPath` | 44/59 项有路径。部分为 Windows 扩展路径形式。仅在预期后端目录内按文件名和元数据核对，禁止跟随任意日志路径 |
| `hasMessages / usage / plan` | 31、25、13 项出现。28 项缺少 `hasMessages`，6 项明确为假，不能混为一种情况 |
| `usage.used / size / models / costEstimated / cost` | 会话快照里出现这些字段。可能是估算或当前值，不应在全局、工作区和每次更新之间相加 |
| `configOptions / configLabels / accumulatedRunningMs` | 可描述保留的选择和累计时间，不能推断每个历史步骤的模型或耗时 |

### Claude Code 的指针核对

33 条索引项中有 20 条带路径，其中 19 条原路径仍可访问。改用后端 ID 与 `%USERPROFILE%\.claude\projects\<项目>\<会话>.jsonl` 的主文件名核对，27 个独立会话中命中 22 个，也覆盖了本次[全部 22 个原生主会话](claude-code.md)。余下 5 个标为原生文件未定位。只有路径缺失时，不能断言从未发生过会话。

### Codex 的指针冲突 U2

26 个独立会话中 24 个带指针。按原文件名在 `%USERPROFILE%\.codex\sessions` 下找到 1 份明文和 23 份追加了 `.zst` 后缀的文件。对这 24 份逐一检查解压后的首行。它们与[Codex 专项](codex.md)的抽样可能重叠，不能合并相加。

| 检查 | 实测 |
| --- | --- |
| 宿主指针、文件名与本机 `state_5.sqlite` 的 `threads.id / rollout_path` | 24 条均能在索引中定位，路径需考虑压缩后缀 |
| 首条 `session_meta.payload.id` 与预期会话 ID | 23/24 一致。1 份内部 `id` 和 `session_id` 都指向另一会话 |
| 冲突文件复核 | 2026-11-19 目录内，冲突文件与以内部 ID 命名的另一文件解压后均为 2,144,164 字节，逐字节相同。冲突文件 640 行，只有一条 `session_meta` |
| 该后端的 ACP 调用 | 2 个会话共 9 个调用键。其中一个会话的 4 个 ID 都能匹配原生 `function_call.call_id` 及其结果。另 5 个位于身份冲突的会话中，停止归属 |

**结论只到文件身份不一致为止。** 这不证明某个产品损坏了记录，也无法推断压缩、复制、同步或归档过程中的责任。保留宿主侧的 5 个观测，明确说明其原生归属未验证。即使找到内部 ID 对应的其他文件，也不能把那 640 行挪到预期会话中。不要修复、改名或删除原始文件。

## 3. ACP 协议如何变成时间线

ACP 是 Agent Client Protocol。日志先是文本头，后面可能跟着 JSON。以下是脱敏字段示意，非原始消息。请求头里的会话标识是缩写，本次 53,311 条更新均只显示完整 ID 的前 13 个字符。

```text
[时分秒] [级别] [来源] [后端#连接] → Request 'session/prompt' (请求号) [session=短标识] params=…
[时分秒] [级别] [来源] [后端#连接] ← Notification 'session/update' [session=短标识] params=…
[时分秒] [级别] [来源] [后端#连接] ← Response 'session/prompt' (请求号) in …ms result=…
```

1. **先划 RPC 范围。** 以文件、后端、连接、发起方向、方法、请求号配对。请求号会复用。保留起止行号，处理并存请求。解析 `params.sessionId` 的完整值，把同连接、同会话的更新关联到候选区间。
2. **再识别更新。** `params.update.sessionUpdate` 区分文本块、工具、计划、用量等。以 `(agentId, sessionId, toolCallId)` 定位调用，`tool_call_update` 按出现的字段更新，状态缺失不能覆盖已有状态。消息块还可保留 `messageId`。参考 [ACP 工具调用约定](https://agentclientprotocol.com/protocol/v1/tool-calls)。
3. **区分回放与新交互。** [ACP 会话协议](https://agentclientprotocol.com/protocol/v1/session-setup)要求 `session/load` 通过更新重放历史，`session/resume` 可恢复上下文而不回放。只有完整区间且会话一致才标注相应来源。缺端点的更新暂不判定实时性。
4. **分开计时。** 请求响应中的 `in …ms` 是宿主一次 RPC 的观测，可能包括子任务或等待。回放日志的时间属于重新展示过程，不能移作原始工具执行时间。没有日期或跨午夜证据时保留原始顺序。

| 观察单位 | Claude Code | Codex |
| --- | ---: | ---: |
| `session/update` 通知 | 53,218 | 93 |
| 涉及的独立更新会话 | 25 | 6 |
| `tool_call` 行 | 14,189 | 9 |
| `tool_call_update` 行 | 28,467 | 8 |
| `agent_message_chunk` 行 | 5,439 | 59 |
| `usage_update` 行 | 2,829 | 3 |
| `session/new` 请求 | 21 | 6 |
| `session/load` 请求，成功 / 报错 | 14 / 2 | 0 / 3 |
| `session/resume` 请求 | 11 | 0 |
| `session/prompt` 请求，严格匹配结果 / 请求总数 | 36 / 40 | 2 / 3 |
| `session/request_permission` 请求 | 346 | 2 |

表中只列部分更新类型。另有 3 行明确标记大帧省略。权限请求从后端发向宿主，部分响应方法名为 `?`，需要用反向 RPC 关系核对，不能直接视为用户同意。Codex 两条有结果的 prompt 均报告 `cancelled`。这些数字不代表产品的普遍成功率。

### 用 Claude Code 原始记录校准重复率

14,189 条 `tool_call` 对应 **8,454 个不同会话内调用键**，其中 3,465 个键出现多次。另有 6 个键只观察到更新，未强行补造初始调用。

- 用完整会话 ID 和调用 ID 核对 `tool_use.id`，4,027 个命中主文件，4,374 个命中子文件，53 个未命中。原生 10,883 个键中没发现跨流重键。未命中的 53 个中有 19 个调用 ID 出现在别的会话，单独用调用 ID 会产生误连。
- 8,401 个命中键中，**669 个**同时在完整的交互区间和加载区间出现。请求和响应必须方向相反，且同文件、同连接、方法与编号相同。两次观察可以来自不同窗口文件。该交集是本次严格匹配下的观测值，不能直接当成全部回放数。
- 放宽方向限制还会纳入 4 条同向的 prompt 响应，交集变成 819。另有一条 prompt 响应没有对应请求。报告采用严格口径。对方向异常的事件保留原样，不自动改写方向。

## 4. U1 · 一次编辑的三次展示

样本取同一 Claude Code 会话和编辑调用。下表中的三份协议日志按各自文件的物理行编号，均从 1 开始。可据请求耗时和行号复查。目录日期不等于每一行实际发生的日期。

| 位置 | 对同一调用的观察 | 能支持的判断 |
| --- | --- | --- |
| 原生主会话 JSONL | 该键仅有一次 `tool_use` 和一次 `tool_result` | 有一对原生调用与返回 |
| 11 月 24 日启动目录，日志 A 的 1254–3331 行 | `session/prompt` 耗时 728,424 ms。2826 行 `edit / pending`，随后 4 次局部更新，2834 行 `completed`，该次 prompt 最终 `end_turn` | 首次观测来自正常交互。728,424 ms 属于整次 prompt |
| 同日另一份日志 B 的 7–975 行 | `session/load` 耗时 1,786 ms。209–210 行重新出现相同调用的 pending 与 completed | 历史重放 |
| 11 月 25 日启动目录日志 C 的 7–975 行 | `session/load` 耗时 6,467 ms。209–210 行再次出现同一键 | 又一次历史重放 |
| 同一会话变更批次 | 同一 `toolCallId` 对应 1 个批次、1 个 hunk，旧范围 6 行、新范围 7 行 | 能定位一条有补丁证据的编辑，不能据此宣称发生三次写盘或最终仍保留该改动 |

适合在界面中显示为 **1 次调用，2 次历史回放，1 个变更批次**。保留三处日志引用，便于检查解析器的判断。

## 5. 文件变更不能只看目录里有多少文件

`manifest.json` 的 `manifest.schemaVersion` 本机均为 1。通过 `manifest.sessions[].sessionId` 关联会话数据的 `data.sessionId`，19/19 对应。清单中的单项 `version` 值不固定，不能代替数据自身的 `schemaVersion`。

| 布局 | 会话数 | 索引文件项 | 关联方法 |
| --- | ---: | ---: | --- |
| v2 · `sessions/<会话>/index.json` | 17 | 2,377 | `data.files[]` 含 `key / path / origin / gen / baseline / batchCount` 等，批次分存于同级 `files/*.json` 里的 `data.batches`。另有 1,056 份 `baselines/*.json` |
| v3 · `sessions/<会话>.json` | 2 | 90 | `data.files[].batches[]` 直接内嵌，需按结构分流 |

2,467 项里，2,236 项 `origin = watched` 均无编辑批次，231 项 `origin = agent` 均有批次。不能将被监视的文件都计作 Agent 已修改。

**v2 片段可以从索引精确定位。** 取索引项的 `key` 原值，按 UTF-8 计算 SHA-256，取十六进制结果的前 32 个字符作为 `prefix`。本次在磁盘上验证了下面三条关系，未把它们当作未来版本的稳定约定。

| 关系 | 本机核对 |
| --- | --- |
| `files/<prefix>.<gen>.json` | 2,377/2,377 命中。计算摘要用 `key`，不能先把它替换成另一个路径表示 |
| `baselines/<prefix>.<baselineGen>.json` | 1,056/1,056 个带基线代次的项命中，仅核对存在性 |
| 索引 `batchCount` 与批次数组长度 | v2 的 2,377 项、v3 的 90 项全部相等 |

953 个批次含 948 个 hunk，54 个批次没有 hunk，39 个有多个。批次可含 `toolCallId / hunks / created`，hunk 记录 `oldStart / oldLines / newStart / newLines / lines`。下表用所有批次的 950 个不同会话内调用键，与两份 **Claude Code** 调用索引比较。此处不把 Codex 当作 Claude 的命中来源。

| 同时命中原生与 ACP | 仅原生 | 仅 ACP | 两者均未命中 |
| ---: | ---: | ---: | ---: |
| 706 | 214 | 15 | 15 |

**再用文件路径交叉核对。** 920 个可回连原生 Claude 调用的批次中，859 个来自 `Edit`、61 个来自 `Write`。索引里的 `path` 与原生 `input.file_path` 直接相等的只有 554 个。按 Windows 规则规范化分隔符、路径段和大小写后，920/920 相等。此处仅用作第二项印证，不据此合并同名文件或推断链接目标。另有 33 个批次找不到对应 Claude 调用。

950 个键中有 947 个涉及一个索引路径，另 3 个各涉及两个路径。这也解释了键数与批次数相差 3。没有命中只能表明这两份索引没有对应键。批次记录、变更是否写入磁盘、最后一次测试是否覆盖该内容、是否进入最终提交，需要各自的证据。

## 6. 复核与局限

在 Windows 仓库根目录运行 `node docs/stage-0/verify-links.mjs`。本次使用 Node.js 22.23.2，无第三方依赖。脚本只输出汇总计数，复核通知量、严格区间交集、调用匹配、压缩文件冲突和批次覆盖。它不读取 SQLite，不检查具体 hunk 文本或生成会话回放。上文的逐行案例与数据库核对是补充调查。

样本来自正在使用的机器，目录会轮转，较旧的指针可能失效。脚本限制单文件及解压结果为 128 MiB，遇到读取异常会停止。仅适用于本次观察的 Windows 目录和日志格式。若要评估将来的产品版本，应先复验日志头、协议方向和文件布局，再比较结果。
