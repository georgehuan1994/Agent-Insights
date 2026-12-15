# Stage 2 · Claude Code 持久化协议与事件重建

[项目首页](../../README.md) · [Stage 0 早期样本](../stage-0/claude-code.md) · [Stage 1 Codex](../stage-1/README.md) · [真实会话逐行复原](cases.md)

先试一个问题。在 304 行的子代理文件里，第 39–42 行的 `parentUuid` 和 `sourceToolAssistantUUID` 都指向第 38 行。**第 40 行究竟是哪次调用的返回？** 在仓库根目录运行下面两条命令就能顺着证据找到答案。

```powershell
pnpm claude:study --lines 269 107 107
pnpm claude:study --lines 304 38 42
```

第一条从主文件第 107 行定位到 304 行的子文件。第二条显示第 38 行有四个工具块，第 40 行对应下标 3 的块。前驱只能找到整行，要继续匹配块内的调用键。详细过程见[案例一](cases.md#1-一个模型消息可以占几行一行可以发起几次调用)。

**本轮的研究单位是带出处的事件。** 每个可见条目都要能回到文件、物理行，必要时还要回到数组下标。一轮对话、一条模型消息、一次工具调用、一次子代理任务有各自的边界。用其中任意一种替代其他三种，都会在本机样本上出错。

## 1. 样本与复核方法

2026-12-15，Windows 本机，UTC+8。只读扫描当前保留的 5 个项目目录，共 92 份 JSONL、135,627,287 字节、39,922 行。全部可解码。35,738 行携带版本号，记录值均为 `2.1.287`。版本号只描述样本，以下规律不推广到所有客户端和历史版本。

| 来源，相对 Claude Code 配置目录 | 本机样本 | 定位依据 |
| --- | ---: | --- |
| `projects/<项目>/<会话>.jsonl` | 26 份，20,175 行 | 物理文件名和行内 `sessionId` |
| `projects/<项目>/<会话>/subagents/agent-<子代理>.jsonl` | 66 份，19,747 行，分属 16 个主会话 | 父目录名、行内 `sessionId`、`agentId` |
| 同目录 `agent-<子代理>.meta.json` | 66 份 | `toolUseId` 与主文件派发块的 `id` 关联，另查 `stoppedByUser` |

主流 249 行没有 `sessionId`，恰为 61 条文件历史快照和 188 条增量。其余主流行的身份均与主文件名一致。子流每行沿用父会话 ID，并携带与子文件名一致的代理 ID。按 `sessionId` 平铺会把这 66 份独立轨迹插进父对话。

### 在 Agent Insights 里核对

1. 运行 `pnpm dev`，打开 [Claude Code 会话列表](http://127.0.0.1:4317/#/claude/sessions)。列表按工作目录分组，顶栏「来源文件」展示本机完整路径、文件短名和纳入的行号范围。
2. 在本次样本的 269 行主会话中搜索 `A:107`，依次点击「调用」和「返回」核对 L107 与 L113。点击「进入 S2」后检索 `S2:38`，可以依次查看四个工具块，选中项会在格式化 JSON 中高亮。若从侧栏「子代理」独立打开这份 304 行文件，则搜索 `A:38`。
3. 输入 `S2:38[2]` 可以单选第二个工具并核对返回 L42。在会话 URL 的哈希路径后加 `?at=S2:38` 可直接打开这组条目。S 编号取决于当前可关联的派发顺序，长期保存链接时优先使用独立子代理的地址。
4. 点击「返回主会话」恢复原查询。清空搜索可在完整时间线继续阅读。行号指源文件物理行，代码栏行号只对应格式化排版。对于已遮盖的字段，原文件仍保留在本机，复制和搜索只使用遮盖后的数据。

### 本机复算

完成项目依赖安装后运行以下命令。数据根目录采用 `CLAUDE_CONFIG_DIR`，未设置时使用当前用户主目录下的 `.claude`。

```powershell
pnpm claude:study
pnpm claude:study --lines 484 40 45
pnpm claude:study --lines 1200 1091 1094
```

[研究脚本](../../src/claude/study.ts)复用[目录枚举及元数据读取](../../src/claude/source.ts)，直接从 JSONL 计数。它独立于 [Web 事件重建](../../src/claude/events.ts)，可用来交叉检查重建遗漏。

- 默认输出 `main`、`child` 两组计数。未出现的类别省略，例如本次没有 `malformed`、`ambiguousToolKeys` 或 `missingParents`。
- `--lines <文件总行数> <首行> <末行>` 使用总行数匿名选中一份文件，行区间包含两端，元数据行也计入。候选数不为 1 时拒绝猜测。输出中 `line` 从 1 起，`index` 是内容数组从 0 起的下标，`messageFirst` 和 `promptFirst` 指同键首次出现的行。输出不含路径、原始 ID、消息、命令、工具输出或推理正文。
- 样本未冻结。新建、续写或清理会话后，数量和总行数定位条件会变化。此时先核对两组计数。脚本按文件核对读取前后的元数据，整个目录没有全局事务快照。遇到坏行时记入 `malformed` 并保留原有行号，统计有缺口时不要据此判断未执行。

## 2. 从磁盘结构建立索引

只列与关系有关的字段。不同类型行拥有的字段不同。

```text
JSONL 记录
├─ type · uuid · parentUuid · timestamp · sessionId · agentId?
├─ user
│  ├─ origin.kind · turnOrigin · promptId · turnPosition · isMeta · isCompactSummary
│  ├─ message.content[] → tool_result.tool_use_id · is_error
│  └─ sourceToolAssistantUUID · toolUseResult.status · toolUseResult.agentId
├─ assistant
│  ├─ message.id · message.usage · message.stop_reason · apiBlockIndex
│  └─ message.content[] → text / tool_use.id · name · input / 其他块
├─ attachment → attachment.type · attachment.origin · source_uuid · delivery_id
├─ queue-operation → operation · commandUuid · deliveryId
├─ system → subtype · logicalParentUuid · compactMetadata.preservedSegment
└─ file-history-snapshot / file-history-delta → messageId · snapshotMessageId
```

### 先定位流，再解析引用

| 问题 | 对应索引 | 本机交叉验证 |
| --- | --- | --- |
| 这条记录来自哪里？ | 项目、会话、主文件或子文件、物理行、块下标 | 2 个 UUID 在不同主文件中重复，同一文件内没有重复 UUID |
| 前一节点是谁？ | 同流 `parentUuid → uuid` | 主流 15,933 条、子流 19,652 条非空前驱全部命中 |
| 哪几行属于同一模型消息？ | 同流 `assistant.message.id` | 主流 6,226 行归为 2,360 组，子流 8,931 行归为 2,925 组 |
| 哪个工具块收到了结果？ | 同流 `tool_use.id ↔ tool_result.tool_use_id` | 全部 12,162 对的结果都位于声明之后，且两个 UUID 引用都能回到声明行 |
| 为什么同一轮多出一条排队输入？ | `attachment.source_uuid / delivery_id ↔ queue-operation.commandUuid / deliveryId` | 191 条主流排队附件全部能找到 `remove` 记录 |
| 哪次文件操作对应哪个快照？ | `delta.messageId → assistant.uuid`，`delta.snapshotMessageId → snapshot.messageId → user.uuid` | 主流 188 条增量两端都能定位，不能据此确认工作树最终内容 |
| 压缩后从哪里接续？ | `logicalParentUuid` 和 `preservedSegment` 的三个 UUID | 61 个边界的旧段和摘要都能定位 |
| 哪个子文件执行了这次派发？ | 同项目、同会话内 `Agent.id ↔ meta.toolUseId`，再核对回执的 `agentId` | 66 个派发都能匹配，65 个回执另有代理 ID |

主流有 3,339 个前驱、子流有 3,510 个前驱被多条记录引用。例如一条工具调用既能成为下一条调用的前驱，也能成为自身结果的前驱。仅凭出边数量无法判断用户是否执行过分叉或回退。

### 再定义回放中的轮次

主文件中 5,818 条 `user` 行可按下面的优先级互斥分类。先排除结构上已经确定的工具结果、压缩摘要和元消息，再判断发言来源。

| 判据 | 主流行数 | 回放含义 |
| --- | ---: | --- |
| 含 `tool_result` 块 | 5,695 | 回连工具调用 |
| `isCompactSummary` | 32 | 关联压缩边界，摘要正文遮盖 |
| `isMeta` | 21 | 元消息，其中含同伴消息 |
| `origin.kind = human` | 61 | 本轮直接输入的起点 |
| `origin.kind = task-notification` | 6 | 任务通知 |
| 中断占位标记 | 3 | 中断提示，不能自动归为新提问 |

另有 191 条主流 `attachment.queued_command`，其中任务通知 154 条、同伴 34 条、带 `humanTurn` 的人工追加 3 条。这些附件不在上表的分母中。26 个主会话合计得到 **61 个对话轮次**。其中一条直接输入含两个文本块，叠加 3 次轮中追加，页面共显示 65 个用户消息条目。子文件中的 6,567 条 `user` 行则包括 6,467 条结果、66 条首行委派任务、29 条摘要、4 条元消息、1 条中断提示。

这里采用面向阅读的分组。样本未观察到顶层 `turnId`。通知能推进 `turnPosition.turnIndex`，压缩摘要又可能携带更小的序号。30 条主流摘要带 `turnOrigin = human`，直接按这个字段划轮会凭空多出 30 次输入。[案例二](cases.md#2-一轮中出现多条-user-该怎样划分)展示了两种误判。

## 3. 全量配对与用量检查

| 指标 | 主流 | 子流 |
| --- | ---: | ---: |
| 调用块 | 5,696 | 6,467 |
| 结果块 | 5,695 | 6,467 |
| 唯一配对 | 5,695 | 6,467 |
| 未见返回的声明 | 1 | 0 |
| 结果显式 `is_error = true` | 135 | 111 |
| 含多个调用且全部配对的消息组 | 1,081 | 1,424 |
| 结果物理行次序与声明次序不同 | 628 | 527 |
| 跨行消息组 | 1,361 | 2,693 |
| 组内 `message.usage` 完全相同 | 1,361 | 396 |
| 组内 `message.usage` 发生变化 | 0 | 2,297 |

**乱序的判据**为按模型消息内的声明行、块下标排列调用，取各自结果物理行号，检查序列是否存在下降。1,155 / 2,505 组出现下降。这个判据证明顺序配对会出错。要证明运行区间重叠，还需要独立的起止时间。[案例三](cases.md#3-工具已返回子代理完成了吗)给出两条子代理轨迹的时间证据。

**用量分两步检查。** 同一消息跨多行时，先比较完整的 `message.usage` 对象。所有主流消息按行累加 `output_tokens` 得到 5,139,671，确认相同后每组计一次得到 1,530,202。子流有 2,297 个跨行组发生变化，这些组的首行 `stop_reason` 都为空，末行才有终止原因。它们与分阶段写入相符，单凭本机事件无法验证最终结算规则。脚本的子流 `outputOnceIfStable = 493850` 仅含用量一致或单行的组，绝不能作为子流总量。

另有 306 个主流结果带 `contentNotInModelContext`。记录可读、模型上下文实际可见、服务端计费是三个需要不同证据的问题。

## 4. 与 Codex 的差异和接入决策

以下对照使用 [Stage 1 的 Codex 本机记录](../stage-1/protocol.md)，聚焦当前可见结构。两个样本的取样时间和规模不同，表中不作产品性能对比。

| 要恢复的事实 | Codex 的主要证据 | Claude Code 的主要证据 | 对 Agent Insights 的影响 |
| --- | --- | --- | --- |
| 文件归属 | SQLite、名称索引、rollout 身份、`history_base` | 项目目录、主文件名、子目录、行内身份 | 分开建立目录，缓存键区分产品和物理来源 |
| 轮次 | `task_started`、`turn_id`、终态事件 | 显式人工输入、委派起点、排队附件、压缩摘要 | 区分协议终态和阅读分组，不把最后一条回复当作整轮成功 |
| 消息粒度 | `response_item` 和 `event_msg` 可描述同一条目 | 一条 `message.id` 可跨行，一行内也可有多个块 | 原始定位保留行号和块下标，统计另按消息分组 |
| 工具执行 | 同类 `call_id` 配对，检查独立命令事件和退出码 | 块级 ID、来源 UUID、`is_error` 及可选结构化回执 | 统一展示调用与返回，保留证据来源和缺口 |
| 子代理 | [父子线程、继承边界和活动事件](../stage-1/threads.md) | 主流派发、旁路元数据、独立子文件、异步启动回执 | 允许跳转子流，启动回执不能结束子任务 |
| 压缩与用量 | [压缩响应 ID、用量记录和累计快照](../stage-1/context.md) | 逻辑前驱、保留区间、摘要锚点、按消息重复或变化的用量 | 分别验证每种压缩关系，暂不把原始读数相加 |

## 5. 接入范围与证据边界

- [会话目录](../../src/claude/catalog.ts)仅采样主文件头尾，最多取开头 640 KiB 和末尾 64 KiB。以文件修改时间排序，窗口外的重命名可能漏掉。子代理使用父会话 ID 和 `agentId` 共同定位。当前样本没有可验证的归档分类。
- [文件读取](../../src/claude/source.ts)检查目录层级、文件名和行内身份，拒绝链接和重复候选。单文件上限 256 MiB。末尾仍在写入的残行暂缓解析，已换行的损坏记录使该文件不可用。子文件缺失或损坏不会阻止查看父会话。
- [回放组装](../../src/claude/replay.ts)只关联有明确派发证据的直接子文件。元数据缺失、重复或与结果冲突时，不提供父子跳转。子目录中新出现的文件和已关联文件的变化都会触发更新提示。
- [事件重建](../../src/claude/events.ts)只把可归属的公开事件送入时间线。原始行 API 仅提供与这些条目关联的记录。压缩摘要、推理块、凭据等经[遮盖](../../src/replay/privacy.ts)后再进入界面。搜索并非对整个配置目录做全文检索，普通对话、路径及工具输入输出仍可能含私人信息。
- `GET /api/claude/sessions` 提供目录。其下的 `/:id`、`/:id/records/:file/:line`、`/:id/search` 和 `/:id/changes` 与 Codex 共用读取、快照和来源校验。行号从 1 开始，块下标从 0 开始。用 `pnpm test` 和 `pnpm test:web` 在临时合成文件上复核跨产品切换和原文对应关系。

产品层的背景资料可参阅 [Claude Code 工作原理](https://code.claude.com/docs/en/how-claude-code-works)和 [Codex App Server](https://developers.openai.com/codex/app-server/)。本文的文件命名、字段关系、样本计数和异常边界来自本机观测，不能据此承诺未来版本格式或复原服务端请求。
