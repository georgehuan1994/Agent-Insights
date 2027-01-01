# Agent Insights SDK 接口可读性与重构

**第一、第二阶段已实施。** 本文以 `apiVersion: 2` 的 [My Agent 示例](../../examples/my-agent/index.ts)为阅读入口。第 1 至 4 节保留重构前的写法与分析，第 5 节介绍[公开 SDK](../../packages/sdk/index.ts)的现有接口。第 6 节的第三阶段构造辅助函数仍待单独评审。

插件作者可以从 [会话目录](../../packages/sdk/session.ts)、[追踪批次](../../packages/sdk/trace.ts)和[活动](../../packages/sdk/entity.ts)直接查看所需字段。活动、事实、关系和证据保留各自的业务含义，共享的业务概念使用具名类型。

## 1. 问题从哪里开始

第一次读 My Agent 时，最自然的问题是：日志里的一条任务，怎样才能变成宿主认识的活动？沿着示例往下读，路径很短。

| 阅读位置 | 插件在做什么 | 先看哪些类型 |
| --- | --- | --- |
| [definePlugin](../../examples/my-agent/index.ts#L150) | 声明插件、消息、授权根和数据源 | `IPlugin`、`ISourceProvider` |
| [discover](../../examples/my-agent/index.ts#L177) | 枚举日志，用首批标题生成会话目录 | `IPluginContext`、`ISessionDescriptor` |
| [open](../../examples/my-agent/index.ts#L197) | 选定入口，在对应根内读取日志，分批交付 | `IEntryPoint`、`ITraceBatch` |
| [decode](../../examples/my-agent/index.ts#L85) | 把一条任务解释为活动、事实和关系 | `IEntity`、`TFact`、`ILink`、`IEvidenceRef` |

重构前，困难出现在[构造活动](../../examples/my-agent/index.ts#L140)时。对 `IEntity` 按 F12，看到的第一行是：

```typescript
export interface IEntity extends Omit<IDecodedEntity, "title" | "titleMessage" | "previewMessages" | "outcome" | "evidence"> {
```

要确认 `id`、`sequence` 和 `scope` 是否必填，读者得先跳到 `IDecodedEntity`，记住它的字段，排除五项，再回到 `IEntity` 合并新增和重新声明的字段。想知道 `status` 的取值，还要沿 `IDecodedEntity["outcome"]` 再跳一次。

维护者写下的是“这两个模型相差什么”，插件作者问的却是“我需要构造什么”。这就是阅读负担的主要来源。把同样的声明移到更多文件里，并不能消除这几次跳转。

## 2. 为什么会有两套模型

SDK 支持两条接入路径。My Agent 自己解释日志并直接提交标准批次；使用 `defineProduct` 的产品插件则先解码，再把产品记录映射为标准批次。

```mermaid
flowchart LR
    example[My Agent 原始任务] --> decode[示例 decode]
    decode --> batch[ITraceBatch]
    product[产品原始日志] --> decoder[产品解码器]
    decoder --> records[IDecodedTraceBatch]
    records --> adapter[defineProduct 适配与语义映射]
    adapter --> batch
    batch --> engine[宿主校验与引擎关联]
```

| 解码器侧 | 标准插件侧 | 两者的实际区别 |
| --- | --- | --- |
| `IDecodedSessionDescriptor` | `ISessionDescriptor` | 标题和提示从原文、消息引用两组字段变为 `TDisplayText`，入口也换成标准入口 |
| `IDecodedEntryPoint` | `IEntryPoint` | 标准入口可以标明授权根 `root`，展示名使用 `label` |
| `IDecoderContext` | `IPluginContext` | 产品解码器使用绑定好的读取服务，标准插件还可以选择其他已授权的根 |
| `IDecodedEvidenceRef` | `IEvidenceRef` | 标准证据包含宿主签发的 `root` 和 `resourceVersion`，同时保留原始位置 |
| `IDecodedEntity` | `IEntity` | 标准活动明确历史范围，区分记录状态、操作事实和各自的结果 |
| `IDecodedRevision` | `IRevision` | 标准修订区分基线、快照和变化 |
| `IDecodedMeasurement` | `IMeasurement` | 标准读数有稳定 ID，可附带来源顺序 |
| `IDecodedTraceBatch` | `ITraceBatch` | 参与者和文件可直接复用，其余集合按标准契约表达，另有原生键引用 |

真正的运行时转换发生在 [defineProduct](../../packages/sdk/decoder/product.ts) 中。例如，它把标题转成 `label`，把记录的 `outcome` 放到 `status`，为证据绑定资源版本，再调用产品提供的语义映射器补全事实和关系。它不会仅凭记录状态推断一次命令已经执行。

**阅读 My Agent 时可以先跳过 `IDecoded*` 系列。** 示例里的 `decode` 是本地函数，返回的已经是 `ITraceBatch`，不是 `IDecodedTraceBatch`。读产品适配器时再回看上表即可。

## 3. 用一条归档样例理解接口

[归档样例](../../examples/my-agent/archive/batch.log)第 1 行的 `/tasks/1` 是检查请求 B。以下只摘录与关联有关的字段：

```json
{
  "id": "check",
  "kind": "command",
  "title": "Check terrain",
  "command": "terrain-check --edge west",
  "submit": "B",
  "run": "runner-9",
  "part": 0,
  "final": true,
  "outcome": "failed"
}
```

这不是三条活动，而是**一条活动承载三项事实**。区分它们的依据是日志提供的原生字段，而不是标题或命令文本。

| 概念 | 这个样例中的对象 | 回答的问题 |
| --- | --- | --- |
| `IEntity` | `check` | 日志里是哪一条活动？ |
| `TFact`：`invocation` | `call:B`，来自 `submit` | 提交了什么请求？ |
| `TFact`：`execution` | `run:runner-9`，来自 `run` | 是否有独立的运行实例？ |
| `TFact`：`receipt` | `reply:check`，由 `part: 0` 和 `final: true` 标明终回执 | 请求收到了什么结果？ |
| `ILink` | `run:runner-9` 经 `executes` 指向 `call:B`；`reply:check` 经 `respondsTo` 指向 `call:B` | 哪次执行、哪份回执属于哪个请求？ |
| `IEvidenceRef` | `archive` 根下的 `batch.log`，第 1 行，指针 `/tasks/1`，版本由宿主提供 | 去哪里核实这些判断？ |

这里有三个容易混淆的数字：物理行号 `1` 从 1 开始；`/tasks/1` 的数组下标从 0 开始；每项事实的 `evidence: [0]` 指向本条实体的第一份证据，不是文件第 0 行。`part: 0` 也是有效分片，不能用真假判断将它丢掉。

同一份样例里的请求 A 是很好的对照：第 1 行只有提交，第 2、3 行分别提供部分回执和终回执。可以确认请求最终成功，却不能据此制造一次实际执行。整份样例应得到 **4 条活动、2 个操作、1 次执行尝试**。这也是重构后值得保留的行为基准，详见[架构说明](README.md)和[插件开发教材](plugin-development.md#第一次调试)。

## 4. 如何看待现有的类型复用

`Pick<Source, Keys>` 只选出指定字段；`Omit<Source, Keys>` 保留指定字段以外的字段。两者都保留选中属性原有的可选性，只在类型检查时生效，不会在运行时筛选、删除或转换对象属性。

| 重构前的写法 | 优点与代价 | 处理方式 |
| --- | --- | --- |
| `IAnalysisBatch extends Pick<ITraceBatch, "diagnostics" \| "measurements">` | 直接列出分析器可追加的两类输出，字段仍为可选 | 保留，运行时仍由宿主校验 |
| `ITraceBatch extends Pick<IDecodedTraceBatch, "actors" \| "artifacts">` | 少写两行，但读者无法在批次声明中看到完整集合 | 直接声明 `actors?: IActor[]` 和 `artifacts?: IArtifact[]` |
| `IEntity extends Omit<IDecodedEntity, ...>` | 节省相同字段，但解码器新增字段会默认进入公共类型，新增必填项还可能破坏已有插件 | 两种模型分别声明 |
| `status?: IDecodedEntity["outcome"]` | 取值自动同步，但记录状态的含义只能到另一个模型里查 | 提取 `TEntityStatus`，与事实的 `TOutcome` 区分 |
| `TFact = IFactBase & (...)` | `role` 能准确收窄类型，但六个分支不便单独查阅和引用 | 具名分支共享 `IFactBase`，保留判别联合 |

判断标准是**将来是否应该一起变化**。六种事实都需要自己的身份和证据，共用 `IFactBase` 有明确意义。解码器新增一个仅用于解析日志的字段，却不应默认改变公共活动契约。反过来，完整声明也有维护成本：共享语义要用具名类型表达，两个模型的转换要有类型检查和样例验证，不能靠手工同步的约定维持。

## 5. 接口设计

### 5.1 让核心接口可以独立阅读

以 [IEntity](../../packages/sdk/entity.ts) 为例，必填字段只有 `id`、`type`、`kind`、`sequence`、`scope` 和 `evidence`。六项必填字段排在最前面，随后按参与者、展示、时间、业务语义和扩展信息排列。以下汇集了活动及其引用的[结果摘要](../../packages/sdk/result.ts)声明。

```typescript
/** 记录自身的状态，`pending` 表示尚未结束，不属于事实结果 `TOutcome` */
export type TEntityStatus = "success" | "failed" | "cancelled" | "denied" | "pending" | "unknown";

/** 可本地化的结果或记录摘要 */
export interface IResultSummary {
	/** 摘要消息 */
	message: IMessageRef;

	/** 是否为清单展示的主结果 */
	primary?: boolean;
}

/** 会话中的一条活动记录，可以承载多项独立事实 */
export interface IEntity {
	/** 入口内稳定且唯一的活动标识，如 `check` */
	id: string;

	/** 记录形式，分为离散事件、持续区间和观察记录 */
	type: "event" | "span" | "observation";

	/** 活动的业务类别，如 `command` */
	kind: string;

	/** 入口内的展示序号，取安全整数，不表示因果关系 */
	sequence: number;

	/** 活动所属的执行流和历史范围 */
	scope: IScope;

	/** 原始证据，允许为空数组，事实以从 0 开始的下标引用 */
	evidence: IEvidenceRef[];

	/** 活动所属的参与者 ID，如 `main` */
	actor?: string;

	/** 原始名称或可本地化的展示名称 */
	label?: TDisplayText;

	/** 来源确认的发言角色与阶段 */
	message?: IMessageRole;

	/** 活动正文，如消息内容或命令输出 */
	text?: string;

	/** 事件发生或区间开始的时刻，单位为毫秒 */
	start?: number;

	/** 区间结束时刻，单位为毫秒 */
	end?: number;

	/** 起止时刻所属的时钟域，默认为 `unix` */
	clock?: string;

	/** 来源记录的非负耗时，单位为毫秒 */
	duration?: number;

	/** 记录自身的状态，不能替代操作事实的结论 */
	status?: TEntityStatus | undefined;

	/** 宿主记录此次观察的阶段 */
	phase?: "live" | "replay" | "restore" | "unknown";

	/** 辅助记录分类 */
	auxiliary?: "mirror" | "fragment" | "reminder" | "boundary" | "metadata";

	/** 按原始顺序提交的事实 */
	facts?: TFact[];

	/** 不属于操作结果的记录附注 */
	annotations?: IResultSummary[] | undefined;

	/** 产品扩展属性，如 `{ stage: "validation" }` */
	attributes?: Record<string, unknown>;

	/** 跨来源关联同一活动的原生键 */
	keys?: ICorrelationKey[];
}
```

相同原则适用于 `ISessionDescriptor`、`IEntryPoint`、`IEvidenceRef`、`ITraceBatch`、`IRevision`、`IMeasurement` 和 `IDiagnostic`。不是把所有嵌套对象内联展开：`IScope`、`ITime`、`IMessageRole` 和 `ICorrelationKey` 都是值得单独阅读的业务概念。

原先的 `status` 和 `annotations` 通过索引访问可选属性，允许显式传入 `undefined`。两处声明保留了该取值，使启用 `exactOptionalPropertyTypes` 的插件也能沿用原有写法。批次提交时仍须符合宿主的序列化规则。

- `IResult.summaries` 和 `IEntity.annotations` 复用 `IResultSummary[]`，前者属于操作结果，后者属于记录本身。`IMetric.mode` 与读数口径共享 [TMeasurementMode](../../packages/sdk/measurement.ts)，保留 `delta`、`cumulative`、`gauge` 和 `estimate` 四种值。
- `IPluginContext.stage` 当前接收构造中的 `IDecodedEntity`，`image` 回调也使用解码阶段的证据类型。不能为了消除类型引用就替换成 `IEntity` 或 `IEvidenceRef`。先保持签名，确有相同语义再提取独立的回调契约。

### 5.2 保留事实的判别联合，给分支命名

[TFact](../../packages/sdk/fact.ts) 的六个分支各有独立名称。以下展示联合及其中一个分支，其他分支沿用各自原有字段。

```typescript
/** 一项可独立核实的操作事实 */
export type TFact =
	| IProposalFact
	| IInvocationFact
	| IExecutionFact
	| IObservationFact
	| IReceiptFact
	| IEffectFact;

/** 一次实际发生的执行尝试 */
export interface IExecutionFact extends IFactBase {
	/** 事实角色 */
	role: "execution";

	/** 尝试的计量单位 */
	unit: "command" | "tool" | "task" | "other";

	/** 已知的运行阶段 */
	lifecycle: "started" | "running" | "ended" | "unknown";

	/** 真实启动时点 */
	start?: ITime;

	/** 真实结束时点 */
	end?: ITime;

	/** 该次尝试的结果 */
	result?: IResult;
}
```

`IFactBase` 继续定义身份、证据下标、动作、时点和来源上报耗时。保留 `TFactOf<Role>`，已有代码仍能使用 `TFactOf<"execution">`，新代码也能直接跳转到 `IExecutionFact`。不要把所有角色的字段合并成一个全可选的大接口，否则无法通过 `role` 排除不合法的字段组合。

### 5.3 按职责组织文件，保留统一入口

各模块按业务职责组织，插件仍从 `@agent-insights/sdk` 导入。

| 模块 | 主要职责 |
| --- | --- |
| `index.ts` | 保留 `@agent-insights/sdk` 的统一导出，区分类型导出与运行时导出 |
| `plugin.ts`、`context.ts`、`resource.ts`、`session.ts` | 插件声明、读取能力、会话发现和入口 |
| `trace.ts`、`entity.ts`、`scope.ts`、`evidence.ts` | 交付批次、活动、作用域和来源定位 |
| `fact.ts`、`action.ts`、`result.ts`、`relation.ts` | 操作角色、动作、结果和对象关系 |
| `revision.ts`、`measurement.ts`、`diagnostic.ts` | 文件修订、计量和诊断 |
| `localization.ts`、`contribution.ts`、`analysis.ts` | 本地化、展示扩展与只读分析视图 |
| `decoder/` | 产品解码器模型及 `defineProduct` 适配逻辑 |
| `validation/` | 插件、消息、序列化等运行时契约校验 |

两套模型分别引用共享概念，由适配层完成映射。统一入口保留解码器相关导出，普通插件无需导入解码器子路径。

## 6. 分阶段实施

| 阶段 | 改动 | 完成条件 |
| --- | --- | --- |
| 一：降低阅读负担 | 在现有入口展开核心接口，提取具名状态、摘要和事实分支，补齐字段说明、单位与样例 | 在示例中跳转到核心声明即可看清必填项；已有插件无须修改，运行时不变 |
| 二：分离职责 | 拆分标准模型、解码器和校验实现，保留入口重导出，核对构建和发布清单 | 从安装包而非仅从工作区能解析全部依赖；原有入口、插件协议和运行行为保持兼容 |
| 三：可选的构造辅助 | 根据多个插件中重复出现的工作，评估事实与关系构造函数 | 新能力可以逐步采用，直接构造 `ITraceBatch` 仍然受支持 |

前两阶段保持运行时行为不变。第三阶段涉及新的运行时 API，需要单独评审。

现有 `ctx.session.fromFile()` 和 `ctx.events.message()` 已经展示了辅助函数的方向。将来可以评估 `ctx.facts.invocation()`、`ctx.facts.execution()` 和 `ctx.links.executes()`，减少重复构造时间对象、端点和关系的代码。它们不能编造原生日志没有提供的执行、终回执或关联依据，也不能把缺失时间当成零。上述三个函数目前不存在。

## 7. 兼容性与验收

**阅读体验。** 从示例的 `discover`、`open`、`decode` 三处开始，检查开发者能否直接回答：目录项需要哪些字段？一批数据能包含哪些集合？一条活动至少要填什么？一次执行与一次请求的结果分别放在哪里？如果仍需在两套模型之间做字段加减，说明这一阶段尚未完成。

**类型契约。** 用 TypeScript Compiler API 在重构前后枚举公开导出，比较必填性、只读性、字段类型、方法签名和判别联合分支。对新旧类型做双向可赋值检查，并单独检查字段集合，因为新增可选字段不一定会导致赋值失败。保留现有导出名、`TFactOf<Role>` 的收窄行为、`apiVersion: 2` 和原有导入路径。不要仅比较类型打印文本，具名别名变化并不意味着业务结构变化。

**运行与发布。** 核对[根包清单](../../package.json)中显式列出的 SDK 文件及 SDK 自身的打包配置；拆分后需确认安装包没有遗漏声明文件或运行时模块。用未修改的 My Agent 和现有产品插件编译、运行，核对请求 A、B 的事实、关联方向、证据位置及统计结果。特别检查 A 没有新增执行，B 的第 0 个分片仍是终回执。

实施重构时运行仓库检查，并按[插件开发教材](plugin-development.md)复验默认根与归档根两种情况：

```sh
git diff --check
pnpm check
pnpm test
pnpm test:web
node dist/cli.mjs plugin check ./examples/my-agent
node dist/cli.mjs plugin check ./examples/my-agent --bind archive=./examples/my-agent/archive
```

默认根应得到 1 个入口、16 条活动。绑定归档根后应得到 2 个入口、20 条活动。

独立安装验证沿用 [CI 工作流](../../.github/workflows/pages.yml)。将环境变量 `AGENT_INSIGHTS_PACK_DIR` 设为临时空目录的绝对路径，运行 `node scripts/pack-release.mjs <该目录>`，再运行 `node --import tsx --test tests/installation/install.test.ts`。该测试在仓库外安装候选包，检查公开类型、插件运行和归档样例。
