# 插件如何从日志生成活动

从 [My Agent 的入口](../../examples/my-agent/index.ts) 看起。先读 `discover` 和 `open`，再看一个任务如何变成带事实的活动。四个官方插件使用同一组公开类型。安装和调试步骤见[插件开发教材](plugin-development.md)。

## 一个入口只发布一次

`discover(ctx)` 列出会话和可打开的入口。用户选择一个入口后，宿主绑定授权目录，调用 `open(ctx, entry)`。插件根据原始协议确认每条活动的事实，按来源顺序交付一个或多个 `ITraceBatch`。宿主收齐后统一检查引用、归并身份、生成操作并发布快照。若读取时来源版本变化，宿主丢弃这次尝试并可重试一次。每次进入 `open` 都从空的解析状态开始。成功后只发布一份快照，取消或失败时保留上一次完整结果。

一次静态分析允许多次读取日志。比如要识别一条后来重复出现的调用键，插件需要先看完同一执行流。若有几条记录共同证明一件事，先在插件内完成配对。已经交付的活动不会被后续批次修改。关系可以先于端点交付。批次只决定一次交给宿主多少数据。

### 只看一个任务

[归档样本](../../examples/my-agent/archive/batch.log)的首行包含两个任务。下表按请求整理，同一行的原始位置必须用任务下标区分。

| 请求 | 日志能证明的内容 | 标准结果 |
| --- | --- | --- |
| A | 首行第一个任务提交渲染。第二、三行返回进度和最终结果，均指向 A | 一个提交，两条回执。没有独立运行编号，执行次数为零 |
| B | 首行第二个任务同时给出提交编号、运行编号和失败终回执 | 同一条活动携带 `call:B`、`run:runner-9`、`reply:check` 三个事实，执行次数为一 |

A 的请求到终回执相隔 40 毫秒，B 执行了 18 毫秒。分片编号从 0 开始，判断有无回执要用 `part !== undefined`。只有 `final: true` 才能标记终回执，进度消息不会结束请求。

B 的证据来自 `archive` 根内的 `batch.log` 第 1 行，指针是 `/tasks/1`。三个事实各自用 `evidence: [0]` 指向所属活动的第一份证据。`executes` 从运行指向请求，`respondsTo` 从回执指向请求。搜索 `command:terrain-check output:tiles-ready` 应为空。命令在 B，输出在 A。

## 开发者要做的判断

| 问题 | 对应类型 | 判断依据 |
| --- | --- | --- |
| 入口对应哪个文件或窗口 | [ISessionDescriptor、IEntryPoint](../../packages/sdk/session.ts) | 指定会话 ID、入口 ID、根别名和资源，必要时声明首选入口 |
| 一个原生对象表示什么 | [IEntity](../../packages/sdk/entity.ts) | 保留稳定 ID、类别、来源序号、流与历史范围、证据。普通发言可直接使用 `ctx.events.message` |
| 记录能证明什么 | [TFact](../../packages/sdk/fact.ts) | 分别判断提议、提交、执行、观察、回执、影响。保留每个角色自己的时点、身份和依据 |
| 两个对象怎样关联 | [ILink、IKeyReference](../../packages/sdk/relation.ts) | 已知本地端点时写类型和 ID。仅有原生键时声明目标角色、依据和置信度，交给引擎保留歧义 |
| 怎样表示修改和读数 | [IRevision](../../packages/sdk/revision.ts)、[IMeasurement](../../packages/sdk/measurement.ts) | 区分基线、快照与实际变更。每次打开独立编号，跨批保留顺序和计量范围 |
| 谁负责显示 | [IContributions](../../packages/sdk/contribution.ts)、[IMessageRef](../../packages/sdk/localization.ts) | 原文用 `{ raw }`，生成标题用 `{ message }`。字段、指标、轨道、列和检查器直接声明 `label: { key }` |

[读取服务](../../packages/sdk/context.ts)按授权根提供文件、JSONL、只读 SQLite 和版本证据。优先复用行引用。读取其他文件后，用该根的 `evidence(path)` 取得版本，再补块下标、指针和遮盖标记。图片登记与长字段暂存都不提交活动。跨入口分析仍由独立的 [analyze](../../packages/sdk/plugin.ts) 读取只读快照，只能追加允许的读数和诊断。

## 四个产品的差异放在哪里

| 产品与代码 | 插件在交付前做什么 | 容易误判的情况 |
| --- | --- | --- |
| [UED](../../plugins/ued/observe.ts) | 在同一窗口和交互区间内合并帧，保留实时、回放、恢复阶段及父派发 | 三张卡片仍为三次观察。只有授权联合后才能关联后端实际执行 |
| [Codex](../../plugins/codex/semantics.ts) | 按物理分支和线程完整消歧，分离继承前缀与回退历史。每批每个集合至多 512 项，父线程先交付 | 被拒绝且无实际退出证据的请求不能算执行。后续轮询保留各自身份 |
| [Claude Code](../../plugins/claude-code/index.ts) | 按[执行流](../../plugins/claude-code/streams.ts)核对调用和回执，再确认唯一无环派发和任务通知 | 启动成功与后台任务失败可以同时成立。缺失起止时间时保留未知 |
| [GitHub Copilot](../../plugins/copilot/index.ts) | CLI 日志按事件配对，VS Code 快照按编辑游标回放。两者最终使用相同活动和事实结构 | 逆序回执依靠原生键。批准不结束请求，拒绝不产生执行，改名保留两端证据 |

命令解释由能确认命令原文的插件显式调用 `analyzeCommand`。静态目标只补充操作意图。结果摘要只属于能唯一确定的结果。无法判定归属时保留活动说明。工作台的标题、预览、短行和详情使用[引擎展示类型](../../packages/engine/view.ts)，插件无需构造这些字段。

## 从旧源码迁移

### 从活动接口初版升级

相对 `cab110e`，SDK 和测试包均未新增公开名称、子路径或上下文服务。以下源码变动直接生效，插件协议仍为 `apiVersion: 2`。

| 旧写法 | 当前做法 |
| --- | --- |
| 空能力清单、继承 `IPlugin` 接口 | `IPlugin` 改为要求至少一种能力的联合类型。用 `definePlugin` 声明来源、分析器或两者，直接访问已声明的能力。扩展内部类型时用交叉类型 |
| `status: undefined` 或 `annotations: undefined` | 省略字段。撤回已有值时删除该字段。建议开启 `exactOptionalPropertyTypes`，不对批次做 JSON 往返 |
| 任意字符串作为关系 | `ILink` 和 `IKeyReference` 共享 12 个标准名称和 `plugin.<id>.<name>`。宿主继续检查实际插件 ID、端点角色、方向与通道 |
| `localized("title", key)` | 使用 `pluginLabels` 返回的 `localized("label", key)`，得到同样的 `label.message` |
| 从请求读取返回文本、结果摘要和状态 | 按已确认的关系定位回执，单独读取执行尝试。多个候选无法消歧时保留原始记录，不借用其他操作的结果 |

### 从产品解码接口升级

以下名称来自重构前的源码（`0b6621a`）。SDK 移除 20 个公开名称，保留 83 个，未增加新的公开名称。源码升级需要修改使用旧接口的插件。当前运行协议仍为 `apiVersion: 2`，本次未改变版本 6 的快照格式。依赖旧 SDK 运行时导出的外部代码需要先迁移再更新依赖。

| 旧源码中的名称 | 迁移操作 |
| --- | --- |
| `defineProduct`、`ISourceDecoder`、`IDecoderSource`、`TSemanticMapper` | 用 `definePlugin` 和 `ISourceProvider`。在 `open` 内读取并配对，把事实放到对应活动上，删除两份数组之间的下标配对 |
| `IDecodedSessionDescriptor`、`IDecodedEntryPoint` | 改用 `ISessionDescriptor`、`IEntryPoint`，把标题和提示改成标准显示值 |
| `IDecoderContext`、`IDecoderFiles`、`IDecodedSourceLine` | 改用 `IPluginContext`、`IFiles`、`ISourceLine`。可选 `stage` 接收 `IEntity`，图片登记只要求证据的路径和行号字段 |
| `IDecoderSessionHelpers`、`IDecoderEventHelpers`、`IDecodedMessage` | 单文件会话与普通消息可用 `ISessionHelpers`、`IEventHelpers`、`IMessage` |
| `IDecodedTraceBatch`、`IDecodedEntity`、`IDecodedEvidenceRef`、`IRelation` | 改用 `ITraceBatch`、`IEntity`、`IEvidenceRef`、`ILink` 或 `IKeyReference`。活动状态使用 `status`，结果状态使用 `result.outcome` |
| `IDecodedRevision`、`IDecodedMeasurement`、`IDecodedDiagnostic` | 改用 `IRevision`、`IMeasurement`、`IDiagnostic`，提供修订种类、读数身份、诊断原因码和消息 |
| `IDecodedContributions` | 使用 `IContributions`。五类声明的 `label` 都直接引用消息 |

既有本地化函数也有调整。`pluginTranslations(id, en, locales, nested)` 返回清单所需的 `messages` 与索引使用的 `translations`。嵌套参数在词典中声明，混合原文需用 `verbatim` 消息包装。`pluginLabels` 为标题、证据名、提示和诊断生成标准字段。`localizePreview` 将预览短语写到活动的 `annotations` 并保留原文标记。见 [Copilot 词典](../../plugins/copilot/translations.ts)。

测试包只保留 `readPlugin` 和 `readAnalysis` 两个运行时入口。把原来的 `readDecoder`、`readDecoderFiles` 改为在临时目录写合成日志，再用 `readPlugin(plugin, root, { sessionId, entryId, roots })` 核验。没有指定入口时优先使用首选项。原生协议的中间判断直接在对应产品的测试中检查。

测试包也移除了 `context`、`emptyTrace`、`merge`、`validateDecodedSessions` 和 `validateTrace`。调用 `readPlugin` 时由宿主绑定上下文、核验目录并收齐所有批次。直接检查返回的 `sessions`、`trace`、`operations`、`issues` 和 `unresolved`。要测试不合规的数据，可在测试来源的 `open` 里交付该样本，并断言读取失败。

## 验收

[分批测试](../../tests/activity-batches.test.ts)覆盖四个官方插件和教学插件。每个样本都对比原始交付、整批交付、逐项交付且关系先到的结果。保持集合内顺序，核对活动、事实、证据、诊断、操作与争议。修改来源时还应通过 `pnpm check`、`pnpm test`、`pnpm test:web` 和 `pnpm test:pages`。独立安装与打包步骤见[贡献指南](../../CONTRIBUTING.md)。
