# Agent Insights 架构与产品设计 V2

## 一、产品定位与总体架构

### 1.1 产品定位

Agent Insights 是一款开源的 **AI Agent 执行分析与调试工具**，面向 Agent 开发者、使用者和研究人员。

它应当具备专业调试工具的分析深度，同时具备普通开发者可以直接上手的使用体验。

用户打开一次任务后，可以从不同角度研究整个执行过程。

- 模型接收了哪些已知上下文，产生了哪些输出。
- Agent 调用了哪些工具，工具的参数、权限和执行结果。
- 多个子代理之间的协作、并行执行和依赖关系。
- 文件在不同执行阶段的内容及变化。
- 每次模型调用的 Token、耗时和费用。
- 异常、重试、上下文压缩和执行中断的发生过程。
- 每项分析结论对应的原始数据。

### 1.2 设计理念

| 参考工具 | 核心理念 | Agent Insights 中的体现 |
|---|---|---|
| Unreal Insights | 多轨时间分析 | Timeline、区间统计、并行执行分析 |
| RenderDoc | 事件定位与状态检查 | Event Browser、State Inspector、资源历史 |
| Chrome DevTools | 多视图联动与交互式分析 | 事件树、调用关系、性能分析、检查器 |
| Perfetto | 通用追踪模型与插件体系 | 执行数据内核、查询引擎、声明式扩展 |

整个产品遵循以下原则。

- **事实与展示分离。** 数据模型保留执行事实，界面负责组织阅读方式。
- **执行与观察分离。** 同一次工具执行可以被多个宿主观察和多次重放。
- **身份与位置分离。** 会话身份、物理文件、数组位置和界面索引承担不同职责。
- **时间与因果分离。** 时间先后和时间重叠不能自动建立因果关系。
- **所有分析均可追溯。** 活动、关系、计量和诊断都有相应依据。
- **所有 Agent 均通过插件接入。** 官方插件使用与第三方相同的 SDK。
- **本地优先、原始数据只读。** 安装后执行一条命令即可打开工作台。

### 1.3 总体架构

```text
┌──────────────────────────────────────────────────────────────┐
│                         Workbench                            │
│                                                              │
│ Explorer   Timeline   Events   Conversation   Files   Stats   │
│ Inspector  State      Compare  Diagnostics    Commands        │
├──────────────────────────────────────────────────────────────┤
│                     Application Services                     │
│                                                              │
│ Workspace   Navigation   Selection   Filters   Layout         │
├──────────────────────────────────────────────────────────────┤
│                       Analysis Engine                        │
│                                                              │
│ Query   Search   Aggregation   Correlation   State   Diff     │
├──────────────────────────────────────────────────────────────┤
│                         Trace Core                           │
│                                                              │
│ Identity   Events   Spans   Relations   Evidence   Artifacts  │
│ Measurements   Observations   Snapshots   Diagnostics         │
├──────────────────────────────────────────────────────────────┤
│                         Plugin Host                          │
│                                                              │
│ Registry   Lifecycle   Process   Resource   Validation        │
├──────────────────────────────────────────────────────────────┤
│                         Plugin SDK                           │
├────────────┬────────────┬────────────┬───────────┬────────────┤
│   Codex    │ Claude Code│  Copilot   │    UED    │ Third Party│
└────────────┴────────────┴────────────┴───────────┴────────────┘
```

各层之间通过明确的接口协作。

插件负责解读 Codex 的 Rollout、Claude 的消息块、Copilot SDK 的事件日志、VS Code 本地聊天快照和 ACP 协议的具体方法。工作台和分析引擎通过统一接口使用解析结果。

---

## 二、核心领域模型

### 2.1 数据来源与执行范围

重新定义会话、文件和分析对象之间的关系。

| 概念 | 英文名称 | 定义 |
|---|---|---|
| 插件 | Plugin | 提供一组数据处理或分析能力的扩展 |
| 数据来源 | DataSource | 一个具有独立身份及配置的数据来源实例 |
| 资源 | Resource | 文件、目录、数据库、日志流等实际数据载体 |
| 会话 | Session | Agent 或宿主自身定义的连续交流身份 |
| 执行入口 | EntryPoint | 用户可选择打开的会话、分支或诊断对象 |
| 执行追踪 | Trace | 围绕选定入口组装起来的执行数据集合 |
| 快照 | Snapshot | 一组确定的来源版本及其分析结果 |

以 Codex 为例：

```text
Plugin: Codex
│
└── DataSource: ~/.codex
    │
    ├── Session T
    │   ├── EntryPoint A    原始历史
    │   └── EntryPoint B    回退后的历史
    │
    ├── Session S           子代理
    └── Session F           分叉线程
```

打开 EntryPoint B 后，插件可以组装以下 Trace。

```text
Trace
├── EntryPoint B
├── Resource A       前 500 条记录
├── Resource B       全部 169 条记录
├── Resource S       子代理记录
├── Resource W       宿主观察
└── Resource F       文件变更记录
```

Trace 的组成必须明确记录每份资源的身份、版本、读取范围及纳入原因。

同一 Session 可以具有多个入口，一份 Trace 可以涉及多个 Session。UED 的一次交互跨越两个 Claude Code 原生会话时，可以在同一个分析范围中保留双方身份及续接关系。

### 2.2 Agent 与运行环境

将产品身份、客户端、执行实例和模型分开建模。

| 概念 | 示例 |
|---|---|
| Agent | Codex、Claude Code、Copilot |
| Client | Codex Desktop、Claude CLI、UED、VS Code |
| Runtime | 实际承载 Agent 执行的运行时 |
| Transport | ACP、其他通信协议 |
| Model | 具体模型及版本 |
| Environment | 本机、WSL、容器、远程主机 |
| Actor | 当前 Trace 中实际参与工作的执行者实例 |

例如：

```text
Client         UED
Transport      ACP
Agent          Claude Code
Runtime        Claude Agent SDK
Model          Claude Sonnet
Environment    Windows
Actor          Main Agent
```

另一项任务可以具有相同的模型，但使用不同的 Agent 和运行环境。

主代理与子代理是执行者实例之间的委派关系。模型选择和客户端来源也可以随任务阶段变化，因此需要允许在相应的执行范围中记录这些信息。

### 2.3 执行数据的基础对象

取消上一版由单个 `Activity` 接口承载全部执行数据的设计。

新内核使用以下独立对象。

| 对象 | 表达内容 | 示例 |
|---|---|---|
| `Event` | 一次离散事件 | 用户提交、权限应答、工具返回 |
| `Span` | 一段执行过程 | 模型调用、工具执行、等待确认 |
| `Observation` | 对某项活动的观察 | UED 更新、历史重放、工具卡片 |
| `Relation` | 对象间的关联 | 调用、返回、委派、继承 |
| `Artifact` | 被访问或生成的资源 | 文件、图片、补丁、运行产物 |
| `Revision` | 某个资源的已知版本 | 修改前文件、修改后文件 |
| `Measurement` | 一次测量 | Token、费用、上下文占用 |
| `Evidence` | 原始证据 | JSONL 行、内容块、SQLite 记录 |
| `Diagnostic` | 值得检查的问题 | 缺失、冲突、格式错误、异常行为 |

`Activity` 保留为 Event 和 Span 等执行对象的通用查询视图。

本章的接口示意分别描述事件、区间和观察。[公开 SDK](../../packages/sdk/index.ts) 用 `IEntity` 表示一条活动记录，通过 `type` 区分这三种形态。

```typescript
interface ITraceEntity {
    id: EntityId
    kind: string
    actor?: ActorId
    evidence: IEvidenceRef[]
    attributes?: Attributes
}

interface IEvent extends ITraceEntity {
    type: "event"
    position: Position
    time?: TimePoint
}

interface ISpan extends ITraceEntity {
    type: "span"
    start?: TimePoint
    end?: TimePoint
    duration?: Duration
    outcome?: Outcome
}

interface IObservation extends ITraceEntity {
    type: "observation"
    observer: ActorId
    phase: "live" | "replay" | "restore" | "unknown"
    position: Position
    time?: TimePoint
}
```

每种对象保留其原生语义。插件能够扩展标准类型之外的活动，扩展名称采用插件命名空间，通用检查器能够显示未知类型的属性及证据。

### 2.4 一次工具调用的完整表达

以 Claude Code 通过 UED 修改价格文件为例。

```text
Model Invocation
    │
    └── Tool Invocation
          │
          ├── Event: Tool Requested
          │
          ├── Span: Permission Wait
          │     └── Event: Permission Granted
          │
          ├── Span: Tool Execution
          │     └── Event: Tool Result
          │
          └── Artifact: price.ts
                ├── Revision 1
                └── Revision 2
```

UED 中的相关记录独立存在。

```text
Observation: ACP Tool Update
    └── observes ──→ Tool Execution

Observation: Session Load 1
    └── observes ──→ Tool Execution

Observation: Session Load 2
    └── observes ──→ Tool Execution
```

最终可以准确表达一次原生执行、三次宿主展示、两次历史重放和一次文件修改。

当原生记录缺失时，宿主观察仍可单独存在。界面明确告知目前只能确认观察，无法确认实际执行。

### 2.5 执行关系图

底层采用带类型的关系图组织数据。

```text
                       Execution Graph
                              │
          ┌───────────┬───────┴────────┬───────────┐
          ▼           ▼                ▼           ▼
      Event Tree   Timeline      Conversation   File History
```

事件树、时间轴、对话和文件历史分别是执行关系图的不同投影。

标准关系包括：

| 关系 | 含义 |
|---|---|
| `contains` | 明确的执行归属 |
| `invokes` | 发起工具或模型调用 |
| `returnsTo` | 返回对应调用 |
| `delegates` | 委派其他执行者 |
| `continues` | 延续已有工作 |
| `forksFrom` | 从已有历史分叉 |
| `inherits` | 继承已有历史 |
| `observes` | 观察某次活动 |
| `reads` | 读取资源 |
| `writes` | 修改资源 |
| `produces` | 产生新版本或运行产物 |
| `summarizes` | 摘要覆盖的历史 |
| `supersedes` | 替换先前状态 |

关系通过标识连接活动或文件，可以附带独立的关联依据。

```typescript
interface IRelation {
    from: string
    to: string
    kind: string
    confidence: "confirmed" | "inferred"
    evidence?: IEvidenceRef[]
}
```

无法唯一确定目标时，保留候选集合与未决原因。候选关系不能直接参与确定性统计。

事件树中的父级由明确的归属关系生成。缺少可靠归属的活动放入已知轮次或独立分组。排序、过滤及展示分组均不改变真实关系。

### 2.6 时间模型

执行数据需要同时支持四种时间情况。

| 时间类型 | 应用场景 |
|---|---|
| Absolute | 具有可靠绝对时间戳 |
| Relative | 相对于某个已知起点的时间 |
| Local Clock | 独立的宿主钟面时间 |
| Sequence | 只有物理记录顺序 |

每个时间点都属于确定的时钟域（Clock Domain），并保留精度及来源。

内核分别维护：

- 资源中的物理顺序
- 事件发生时间
- 数据写入时间
- 供用户阅读的展示顺序

具有明确时间映射的轨道可以共享时间轴。无法可靠对齐的轨道独立显示，仅通过已经核实的活动关系进行联动。

时间计算区分：

- Wall Time，实际经过时间。
- Total Duration，各活动耗时之和。
- Active Time，活动区间并集。
- Wait Time，能够明确确认的等待时间。

只有具备相关依据时才提供对应指标。并行运行期间的累计执行时间可以超过自然经过时间。

### 2.7 文件与状态模型

文件使用 Artifact、Revision、Change 和 Checkpoint 共同表达。

```text
Artifact: src/price.ts

Revision 0         Original
    │
    ├── Change 1   修改比较条件
    ▼
Revision 1
    │
    ├── Change 2   调整运费
    ▼
Revision 2
    │
    └── Checkpoint
```

文件身份独立于路径，允许通过明确的重命名操作建立路径变更历史。

资源版本可以来自完整快照、可靠基线加补丁、局部差异或仅有的修改描述。界面需要区分完整内容、可还原内容、局部内容及不可用内容。

State Engine 根据指定事件边界及检查点还原可以确认的状态。支持查看事件发生前和发生后的文件状态。

### 2.8 计量模型

所有统计数据都需要给出明确的计量语义。

```typescript
interface IMeasurement {
    metric: string
    subject: string
    value: number
    unit: string
    mode: "delta" | "cumulative" | "gauge" | "estimate"
    scope: string
    deduplicationKey?: string
    evidence?: IEvidenceRef[]
}
```

指标注册时定义适用对象、覆盖范围、单位及允许的聚合方式。

内核统一处理以下情况：

- 同一响应多次报告相同用量。
- 同一响应的用量逐渐更新。
- 请求累计输出与末次输入。
- 父代理与子代理的费用覆盖范围。
- 上下文占用、上下文容量和累计 Token 消耗。
- 继承记录、历史重放及重复观察。

无法可靠聚合时，在统计面板展示独立读数与缺失说明，不生成误导性的总量。

---

## 三、插件体系与公开接口

### 3.1 插件能力

所有官方插件和第三方插件使用同一份 SDK。

一个插件能够组合四种能力。

```text
Plugin
├── Source Provider
├── Correlation Provider
├── Analyzer
└── Presentation Contributions
```

| 能力 | 职责 | 是否必需 |
|---|---|---|
| Source Provider | 数据发现、加载及执行过程还原 | 接入 Agent 时必需 |
| Correlation Provider | 建立跨来源关联 | 可选 |
| Analyzer | 产生统计结果及诊断 | 可选 |
| Presentation | 贡献轨道、字段和检查器 | 可选 |

允许仅提供分析能力的插件。例如开发者可以独立编写一个重复工具调用分析器，应用于所有支持对应标准语义的 Agent。

### 3.2 数据源接口

核心接口围绕发现和打开两个操作建立。

```typescript
interface ISourceProvider {
    discover(
        ctx: IPluginContext
    ): AsyncIterable<ISessionDescriptor>

    open(
        ctx: IPluginContext,
        entry: IEntryPoint
    ): AsyncIterable<ITraceBatch>
}
```

`discover` 负责快速列出入口，避免在会话列表阶段读取全部正文。

`open` 负责根据选定入口加载需要的全部资源，完成原生数据的还原。

```typescript
interface ITraceBatch {
    actors?: IActor[]
    entities?: IEntity[]
    relations?: IRelation[]
    artifacts?: IArtifact[]
    revisions?: IRevision[]
    measurements?: IMeasurement[]
    diagnostics?: IDiagnostic[]
}
```

SDK 支持预先创建局部标识、前向引用、分批提交及扫描结束后的延迟关联。

### 3.3 简单插件开发体验

虽然核心接口支持复杂数据来源，但接入简单 Agent 时不需要了解所有概念。

目标开发体验如下：

```typescript
import { definePlugin } from "@agent-insights/sdk"

export default definePlugin({
    id: "example.my-agent",
    name: "My Agent",
    version: "1.0.0",
    apiVersion: 1,

    source: {
        async *discover(ctx) {
            for await (const file of ctx.files.glob("sessions/*.jsonl")) {
                yield ctx.session.fromFile(file)
            }
        },

        async *open(ctx, entry) {
            const file = await ctx.files.resolve(entry)

            for await (const row of ctx.jsonl(file)) {
                yield ctx.events.message({
                    role: row.value.role,
                    text: row.value.text,
                    time: row.value.timestamp,
                    evidence: row.ref
                })
            }
        }
    }
})
```

SDK 为简单插件自动生成入口、局部标识、顺序信息和证据引用。具有复杂身份与执行关系的 Agent 可以使用完整接口。

开发者接入后直接获得会话列表、消息阅读、事件浏览、搜索、时间轴和原始证据查看能力。

### 3.4 资源访问接口

SDK 提供统一资源读取能力。

```text
ctx
├── files
│   ├── glob()
│   ├── resolve()
│   ├── text()
│   ├── lines()
│   └── bytes()
├── json()
├── jsonl()
├── sqlite
│   └── openReadonly()
├── session
├── events
├── spans
├── relations
├── metrics
├── diagnostics
├── progress
└── signal
```

所有访问经过宿主提供的资源服务，自动登记实际依赖的文件、目录成员、数据库及其版本。

数据来源标识、入口标识和资源句柄分开管理。

- 插件提供在自身来源范围内稳定的局部标识。
- 内核负责生成全局唯一的对象标识。
- 资源句柄只在有效访问范围内使用。
- 重启后可以依据稳定入口重新解析资源。
- 已失效的证据不能静默指向另一个版本的相同位置。

### 3.5 插件生命周期

```text
Register
    │
    ▼
Discover
    │
    ▼
Open Entry
    │
    ▼
Read Resources
    │
    ▼
Decode / Reconstruct
    │
    ▼
Resolve Local Relations
    │
    ▼
Validate
    │
    ▼
Publish Snapshot
    │
    ├── Correlate
    ├── Analyze
    └── Query
```

原生插件负责完成自身产品的还原。

插件产出的批次先进入临时构建区，允许引用尚未提交的对象。完成后由内核验证标识、关系、证据与字段，原子发布快照。

取消、超时或解析失败不会覆盖已经可用的快照。允许提交明确标记为不完整的分析结果，并附带数据缺口。

跨来源关联及分析结果作为独立版本发布。UED 索引尚未完成时，Codex 和 Claude Code 会话可以正常打开。

### 3.6 跨插件关联

插件通过公开的关联键协作。

```typescript
interface ICorrelationKey {
    namespace: string
    scope: string
    value: string
    version?: number
}
```

例如：

```text
Claude Code 插件
    │
    ├── 提供 claude-code.session@1
    └── 提供 claude-code.tool-call@1

UED 插件
    │
    ├── 使用 claude-code.session@1
    ├── 使用 claude-code.tool-call@1
    └── 使用 codex.tool-call@1
```

内核根据插件声明发现潜在的关联方，提供按键查询和批量匹配能力。关联插件只接触提供方公开的数据。

关联结果包含：

- 两端对象的稳定定位信息。
- 两端对应的快照版本。
- 关联类型与依据。
- 明确匹配、未匹配、候选冲突等状态。

关联插件提交一次有向关系，内核建立双向查询索引。

任意一端发生版本变化，旧关联结果失效并重新核验。异步返回的结果不能写入已经切换的任务。

### 3.7 声明式界面扩展

先注册字段及指标，再声明展示方式。

```typescript
contributes: {
    fields: [
        {
            id: "model.name",
            title: "Model",
            type: "string",
            searchable: true,
            sortable: true
        }
    ],

    metrics: [
        {
            id: "context.tokens",
            title: "Context Usage",
            unit: "token",
            mode: "gauge",
            aggregation: "last"
        }
    ],

    tracks: [
        {
            id: "context",
            title: "Context",
            type: "counter",
            metric: "context.tokens"
        }
    ],

    inspectors: [
        {
            id: "model",
            title: "Model",
            type: "properties",
            fields: ["model.name"]
        }
    ]
}
```

工作台提供以下标准渲染组件。

| 类型 | 组件 |
|---|---|
| 基础数据 | Properties、Table、Tree、JSON |
| 文本 | Text、Markdown、Code、Terminal |
| 文件 | Diff、File Preview、Revision History |
| 分析 | Counter、Chart、Timeline、Statistics |
| 关联 | Entity Reference、Evidence List、Relations |

字段定义同时决定搜索、排序、筛选、格式化、按需加载和隐私策略。

插件不能直接注入浏览器脚本或修改工作台 DOM。

### 3.8 开发、安装与调试

提供以下命令。

```bash
ainsights
ainsights serve

ainsights plugin create my-agent
ainsights plugin dev ./my-agent
ainsights plugin check ./my-agent
ainsights plugin install ./my-agent

ainsights plugin list
ainsights plugin enable my-agent --trust
ainsights plugin disable my-agent
ainsights plugin remove my-agent
```

开发模式提供热重载、示例数据、插件日志、执行耗时、解析统计及契约错误定位。

`plugin check` 验证：

- 插件清单与 SDK 版本。
- 身份稳定性和重复标识。
- 前向引用和关系完整性。
- 证据有效性。
- 字段注册及指标聚合规则。
- 取消、异常和来源变更处理。

支持本地 TypeScript 插件开发、市场、npm 包和本地归档安装。第三方代码须逐版确认来源和摘要。插件在独立进程中运行，限制资源占用并隔离运行故障。详见[插件安装与发布](../plugins.md)。

---

## 四、工作台与交互设计

### 4.1 整体工作台

从会话列表打开任务时，工作台默认进入「对话」并选中第一条主线消息。没有此类消息时进入「事件」并选中第一项活动。已有定位链接和浏览历史优先恢复指定的页签与活动。使用者可以从消息之间的操作摘要或时间轴定位异常，再核对证据、固定基准和比较复测结果。

桌面端每次打开或刷新工作台都展开左侧会话列表。会话与插件共用同一个左侧面板，点当前图标收起面板。切回会话时恢复搜索词、筛选条件、分组和滚动位置。插件入口展示扫描状态、版本、扩展及重新扫描操作，打开插件保留中央工作区和检查器。

| 区域 | 默认尺寸 | 主要操作 |
|---|---|---|
| 顶部导航 | 高 36 px | 前进后退、切换入口、命令搜索、切换检查器 |
| 左侧窄栏 | 宽 46 px | 顶部切换会话和插件，底部打开设置、切换主题与语言、重置布局 |
| 设置标签页 | 使用分析区和检查器的空间 | 搜索、分类导航、浏览器偏好和实例更新策略 |
| 左侧面板 | 默认占工作区宽度的 17.85%，最小宽 196 px | 搜索、按产品筛选、折叠项目、收藏或查看插件 |
| 执行概览 | 中央区域高度的 34%，可临时放大至 60% | 定位活动、切换时钟、缩放、框选和管理轨道 |
| 分析视图 | 占满余下空间，事件行高 24 px | 切换视图、查询、异常导航和列设置 |
| 检查器 | 默认占左侧面板以外可用宽度的 38.3%，最小宽 288 px，可最大化 | 查看执行结果、状态、关联、证据和比较 |
| 状态栏 | 高 22 px | 只读状态、会话总数统计、诊断和快照信息 |

工作区不含常驻窄栏。三栏同时展开时，左侧面板、中央分析区和检查器默认约占 18%、51% 和 31%。拖动分隔线或使用方向键调整后，工作台按像素保存该面板的尺寸，双击分隔线恢复默认比例。手动收起会话列表只在当前页面生效。按 `Ctrl+P` 切回会话列表并聚焦搜索框。从左下角「设置」重置布局会恢复桌面列表和默认比例，保留当前主题。

设置标签页独立于会话定位，打开时不改写会话地址。工作区保留后台页面的尺寸和组件状态，避免切回时丢失时间轴范围、列表和检查器的阅读位置。设置页的分类和跳转使用稳定标识，搜索匹配本地化文案。常用设置与所属分类共用配置值，搜索时每项只展示一次。

设置页和管理中心共用实例管理状态。显示语言使用浏览器的站点偏好，更新策略通过现有管理接口逐项保存。管理中心保留安装、授权和手动升级操作，从「语言」和「更新」页可直达对应设置。没有管理服务时隐藏相关入口。

扣除常驻窄栏后可用宽度不超过 900 px（窗口宽度不超过 946 px）时，左侧面板和检查器改用抽屉。会话抽屉默认收起，成功打开会话后自动收起。抽屉和最大化检查器都为窄栏留位。切回桌面布局时，左侧面板恢复到进入窄屏前的显示状态。事件列表按中央区域的实际宽度选择列偏好，宽度不超过 560 px 时默认省略开始时间。

#### 视觉与图标

- 首次使用为深色，沿用用户保存的深浅主题。面板、工具栏、浮层使用中性灰背景和 1 px 分隔线。数字、路径和代码使用等宽字体或等宽数字。
- 蓝色指示焦点、选中、激活和当前时间。焦点移走后，选中行保留蓝色侧线，背景转为中性灰。
- 红色标示失败与拒绝，琥珀色标示等待或提醒。普通成功状态用次要文字，增加与删除使用带正负号的差异行。轨道颜色只在图内区分类别，异常有独立标记。
- 工作台样式在 `style.css` 中定义主题和基础控件，目录、事件与详情分别复用这些变量。隔离页面在 `flame/index.html` 对应两套主题。

工作台图标统一由 `icons.ts` 按需引入 Phosphor SVG 组件，随应用打包，不加载图标字体或在线资源。品牌标识保持原样。图标默认 16 px，事件树用 12 px 实心三角指示折叠状态，表头排序指示器为 14 px。页签使用文字，纯图标按钮提供操作名称和提示。

| 用途 | 图标与样式 |
|---|---|
| 活动类别 | 中性色 `fill`。轮次 `Stack`、消息 `ChatCircleDots`、模型 `Cube`、代理 `Robot`、工具 `Toolbox`、命令 `Terminal`、权限 `Key`、文件 `FileText`、观察 `Eye`、其他事件 `Diamond` |
| 对话角色 | 用户和助手使用不同头像并标出角色，展开后的执行记录沿用事件类别图标 |
| 执行状态 | 失败用 `XCircle` 的 `fill`，拒绝用 `Prohibit` 的 `bold`，等待用 `HourglassMedium` 的 `fill`，均保留状态文字 |
| 工具操作 | 默认 `regular`，收藏和书签激活后用 `fill`。聚焦用 `CrosshairSimple`，返回全局用 `ArrowsHorizontal`，层级和平铺分别用 `TreeStructure` 和 `List`，比较用 `GitDiff` |

### 4.2 会话浏览器

会话按项目分组，收藏置顶。项目标题用独立底色、文件夹图标和粗体名称区分，右侧显示筛选后的会话数。点击标题行可折叠或展开分组，折叠不影响计数。上下键移动焦点，左右键折叠和展开分组，回车打开会话。

会话行以缩进和竖线标明所属项目。第一行显示标题和最近更新时间，第二行显示带产品图标的彩色 Agent 徽标和中性客户端徽标。客户端未知时只显示 Agent。存在多个执行入口时，顶部导航提供分支选择。

搜索框下方的 Codex、Claude、Copilot 快捷按钮沿用会话徽标的产品图标和配色，选中时以产品色填充整个按钮。快捷按钮与「更多筛选」中的 Agent 下拉框共用同一个单选条件。点击其他产品可切换，点击已选产品可取消 Agent 限制。两种操作均保留搜索词及客户端、项目、时间和状态条件。其他插件可通过下拉框选择。

会话列表移除「UED 诊断」入口和分类浏览，其他插件仍可注册独立的宿主诊断入口。从检查器的「关联」、已有链接或历史记录打开 UED 记录时，主区域显示该记录，左栏仍可浏览普通会话。状态栏的诊断计数继续打开当前会话的统计视图。

### 4.3 时间轴

时间轴在同源子页面使用 Canvas 2D 绘制。工作台按时钟和轨道投影活动摘要，通过活动标识同步选择、标记及分析区间，证据正文留在工作台。浏览器按需绘制可见区域，命中检测复用当帧实际绘制的位置。

默认优先显示用户指令、模型用量、文件操作、终端命令和子代理。其余轨道优先显示轮次与异常，用户保存的排列顺序优先。放大面板临时增加可用高度，还原后沿用用户之前设定的高度，两次操作均保留选中活动、标记、可见视窗和分析区间。

模型用量只占一行，默认展示输入。当前时钟下整场会话只有输出增量时自动显示输出，输入读数为零或仅当前视窗缺少输入时保持输入。两项都可用时，轨道标题提供切换入口。切换后重新计算所选指标的刻度和柱顶读数，保留轨道顺序、可见视窗、分析区间、标记和选中活动。

用量柱只合计 `tokens.input` 或 `tokens.output` 中单位为 `token` 且允许求和的增量。时间轴和统计先按覆盖范围、指标、口径、单位与去重键保留末次读数，再筛选活动。缓存读写量仅作明细。累计值、快照、估算值和其他指标保留独立轨道。

密集时按固定的相对时间区间聚合，主助手与子代理分色堆叠。单击聚合柱列出来源活动和各自的贡献，单击单条读数定位到原活动。

子代理派发条带只嵌入同一时钟、已确认归属且位于派发区间内的调用。紧凑视图合并重叠的派发，放大后并行派发独立分行。在顺序轴上，每条记录按当前快照中的活动顺序占用一个位置。

水平分隔线从轨道标题延伸至画布右侧，同一轨道内的重叠层用较淡的线区分。指针位于标题、活动条或轨道空白处时，整条轨道同步高亮。多层轨道向上滚动时，标题在自身范围内保持可见。

支持三类基本轨道。

| 轨道 | 用途 |
|---|---|
| Event Track | 离散事件、异常、提交、检查点 |
| Span Track | 模型调用、执行区间、并行操作及等待 |
| Counter Track | 上下文占用、累计用量及其他数值变化 |

时间轴和顺序轴都用普通滚轮上下浏览轨道，轨道名与图形同步滚动。按住 Shift 滚动、触控板横滑或横向拖动可平移，按住 Ctrl 滚动以指针处的坐标为中心缩放。底部半透明滑块可见高度 5 px，操作区域高 11 px，支持拖动、方向键、翻页键及 Home、End。全局视窗下滑块铺满并淡显。

按住 Shift 拖动框选分析区间，松开鼠标后生效。平移、缩放、聚焦和返回全局只改变可见范围。单独清除框选时保留其他筛选条件，切换时钟域时重置视窗与区间。

点击事件树或平铺列表中的活动时，时间轴选中对应条目，保持当前缩放和框选区间，将目标平移到视窗中央。活动长于视窗时优先显示起点。已收起的执行概览和目标轨道会自动展开，离屏轨道会滚入视口。手动平移后可再次点击同一行重新定位。当前时钟没有对应坐标时保留原视窗，并提示可切换到顺序轴。

消息轨道用上方的菱形标记用户，下方的圆点标记助手，颜色与图例对应。悬停时工作台用活动摘要显示角色和发言预览。阅读对话时，从时间轴选择执行活动会在原页签展开它所在的段。

普通活动轨道将重叠活动分配到最多八层，第八层保留重叠的候选活动。密集区域一次点击命中多项时列出候选。消息轨道跨层查找相同位置附近的发言，候选显示序号、角色和预览。即使两条记录的时间戳和内容相同，也能按各自的活动标识定位。

用户可以在时间视图和顺序视图之间切换。独立时钟域分别显示，避免制造无法验证的跨来源时间关系。

### 4.4 事件浏览器

「事件」默认逐条展开真实活动。名称列优先显示消息角色或具体操作、对象预览和必要的遮盖提示，宽度允许时在右侧淡显协议原名。窄列优先保留具体命令，可悬停或查看详情核对完整字段。「对话」中的执行记录和命令面板沿用原有顺序。

```text
Name                        Start      Duration   Status
──────────────────────────────────────────────────────────
▾ Turn 01                   0.00s       24.80s
  ├─ User Message
  ├─ Model Invocation       0.12s        3.20s    ✓
  ▾ Tool Invocation
    ├─ Permission           3.32s        0.40s    ✓
    ├─ Command Execution    3.72s        2.41s    ×
    └─ Tool Result
  ▾ Subagent
    ├─ Search
    └─ Read File
  ├─ File Change                                 ✓
  ├─ Command Execution      8.02s        1.60s    ✓
  └─ Assistant Message
```

提供层级视图与平铺视图。

层级视图适合分析执行归属，平铺视图适合按时间排序、筛选同类活动和比较耗时。

层级视图每级缩进 24px，同级各行都为折叠按钮预留 16px。名称列最多显示六级缩进，窄列减少缩进层数以保留标题空间。更深的活动保留实际层级和键盘导航。

在筛选前按来源和轮次记录每条活动的主线前文。滚动时用首条可读活动确定本轮提问、最近的用户补充和助手发言。提问与补充共用一行，助手发言单独一行，首条正文已经显示的发言不再重复。点击可返回原消息。即使发言被筛选掉，前文仍可核对。平铺排序后只标明首行的上下文。

层级视图中，发言后的执行段显示本段命中数和异常数，允许单独收起。前文和段落只解释先后顺序，不增加事件、不计入命中，也不改变父子关系。已知子代理沿用派发时的主线前文。

固定的提问和进度复用会话、轮次的空间。缺少发言时沿用祖先路径。其余真实父项由外到内固定，滚出分支时内层先退出。计算祖先位置时从最多 5 行、列表高度三分之一的预算中扣除对话前文，空间有限时优先显示最近的祖先。点击固定行可回到该事件并查看详情，点击三角可收起分支。

事件树只显示当前分支的一条细竖线，从父项图标下方延伸至最后一个直接子项的行中点。悬停时跟随指针，移出或用方向键导航时跟随选中项。展开的父项显示自己的分支，叶节点和已折叠的节点显示上级分支。收起包含选中项的分支时，选择移到被收起的父项。筛选和折叠会重新确定线的终点，虚拟滚动时无需同时渲染两端。平铺和对话视图不显示参考线。

用户可以自定义列，点击表头排序后自动转为平铺。查询与框选取交集，失败和拒绝都计为异常。「仅看异常」独立开关保留查询，上一项和下一项异常使用同一范围内的活动。

上游调用方无法确认时，界面保留独立执行条目，并在关联面板中展示同期候选和缺少的依据。

### 4.5 对话视图

「对话」与「事件」共用快照、活动标识和检查器。工作台按来源顺序读取活动摘要，先按已确认的归属组织对话，再应用查询、框选和异常筛选。

**发言与消息目录**

主线逐条展示 `message.user` 和 `message.assistant`，保留所有进度消息。宿主观察、上下文和派发输入只在执行记录中出现。确认归属于子代理的记录随派发活动展开，包括晚于主线程回复才写入的子代理记录。

Codex 可将同一条发言分别写入 `response_item.message` 和 `event_msg.item_completed`。同一轮次、同一角色的两条记录优先按唯一消息标识配对，正文须一致，回复阶段不能冲突。合并后保留两份证据，只补齐缺失的回复阶段。

用户发言缺少一侧标识时，还可核对相邻的两类记录，要求模型侧明确标记 `user.text`。两侧标识分别为模型消息 ID 和客户端 UUID 时，还需核实两侧显式轮次相同、时间差不超过 50 毫秒、文本块逐项一致且候选唯一。仅凭内容相同或时间接近无法合并发言。

来源明确时，助手消息按 `attributes.phase` 标明进度、阶段答复或最终答复。缺少阶段时保留「助手」标签。「消息目录」提供独立的预览搜索，默认排除明确标为 `commentary` 的进度消息，勾选「包含进度」后列出全部主线发言。目录保留无时间戳的消息，选择后按活动标识定位。

**固定发言与定位**

对话与事件共用筛选前建立的主线前文索引。滚动时，用户提问和最近补充共用第一行，最近的助手发言单独一行。长消息的标题滚出可读区域后即显示摘要，滚回时撤下对应摘要。进入新提问时清除上一轮的助手发言。点击摘要回到原消息开头。

固定摘要不计入命中数，也不参与虚拟列表的行高计算。切页时以未被摘要遮挡的正文为准。仅滚动对话不会改变检查器的选择。

第一条发言之前、相邻发言之间和最后一条发言之后的执行记录默认折叠。已知轮次切换时另起一段。摘要优先列出命令、文件、代理和工具，并显示当前筛选命中的活动数。失败和拒绝有独立的定位按钮，多项异常可以在段内逐次访问。展开段只改变呈现方式，活动总数、耗时和证据归属保持不变。

活动组与发言使用不同的通栏底色。展开后，组内活动缩进排列，逐行交替底色。选中组内活动时，组头同步高亮。收起后组头标示当前位置，详情仍指向同一条活动。重新展开后，选中标记回到原活动行。

「对话」和「事件」间普通切页时，优先定位当前正文中可见的选中项。它离屏时，按第一条未被固定祖先遮挡的正文标识接着读，检查器和时间轴保持原选择。收起的执行段用组内的真实活动标识关联。目标在手动收起的段或分支内时停在组头或最近可见祖先。

从目录、时间轴或异常导航跳转、在筛选框按回车时，工作台定位原活动并按需展开目标段。筛选外的定位目标临时显示，排除在匹配数之外。对话的展开状态与事件树的折叠状态独立，前进和后退分别恢复各自的状态及阅读位置。列表只挂载视口附近的行，选中长消息时按需读取超出预览的正文。

### 4.6 文件视图

Files 以资源为中心提供执行过程分析。

```text
Files
├── src/
│   ├── price.ts              M   +1 -1
│   └── checkout.ts           R
└── tests/
    └── price.test.ts         A   +28
```

选中文件后显示：

- 读取及修改历史。
- 参与操作的 Agent 和工具。
- 已知版本及检查点。
- 修改前后差异。
- 每项变化的原始证据。

支持选择任意两个可还原版本进行比较。

未获得可靠文件基线时只展示已经保存的差异或变更描述，不使用当前工作目录的文件冒充历史内容。

### 4.7 统计视图

Statistics 分析当前任务或用户选定的分析区间。

| 分类 | 主要内容 |
|---|---|
| Execution | 实际经过时间、执行时间、并行程度及等待 |
| Models | 调用次数、耗时、模型分布 |
| Tools | 调用次数、成功与失败、耗时排名 |
| Agents | 主代理和子代理的活动分布 |
| Usage | Token、上下文占用及可确认的费用 |
| Files | 文件读取、修改次数和差异 |
| Diagnostics | 数据缺口、异常、冲突和潜在低效行为 |

所有统计结果都可以反向展开到参与计算的原始对象。

统计面板明确展示计算范围、数据覆盖程度和计量单位，避免在部分记录缺失时给出貌似精确的结果。

### 4.8 检查器与状态检查

右侧 Inspector 提供四个主要入口。

```text
Details    State    Relations    Evidence
```

**Details**

根据选中对象动态展示属性、输入、输出、参数、权限、退出码及文件差异。

上下文活动的详情先说明用途，再展示日志中可核实的字段和脱敏后的可见正文。项目指令和环境说明取自历史记录，不从当前磁盘文件或运行环境补写。证据投影只保留本条记录中可公开的字段，工具用途和跨记录推导的状态变化单独展示。

- Codex 按内容块的来源标记区分模型基础指令、开发者要求、宿主技能、操作权限、按需加载的工具、代理角色和协作模式。列表概括指令用途，详情和证据按块保留日志中的指令正文，遮盖其中的凭据。环境状态中的多代理使用提示在写入该提示的记录中展示，前后值用字符数概括。
- `additional_tools` 按顶层条目统计声明数。展开命名空间可查看子工具名称，已知用途按命名空间和工具名从本地说明中匹配。未知用途不推断，原始工具说明和参数定义不进入投影。实际调用和返回由相应执行活动记录。
- `world_state` 按线程独立还原可见状态。`full: true` 用完整快照替换旧基线，`full: false` 只合并本次更新的字段，`null` 表示删除。详情对照变更前后的值，包括命令会话的新增、删除、从 `Running` 到 `Exited` 的状态变化和 `in_use` 占用标记。`full` 标记或状态对象无效时清空基线。缺少完整基线时只显示本次写入或请求删除的字段，不推断原值。

命令和输出优先展示。命令区分程序名、参数、变量与字符串，输出标记状态、耗时和文件位置，结构化参数按 JSON 缩进和着色。退出码、工作目录和路径显示在活动属性中。

检查器将 `apply_patch`、统一差异和按路径记录的 `changes` 展开为可折叠的文件列表，逐文件显示增删行数，仅在来源提供足够信息时标注行号。大段内容会减少高亮或回退到原文。预览只呈现文本，不执行命令或解析日志中的 HTML。切换「原文」可以核对当前字段，复制始终保留该字段的完整内容。

**State**

借鉴 RenderDoc 的状态检查理念，根据选中事件的执行边界查看已知状态。

```text
Execution State
├── Active Agents
├── Pending Tools
├── Known Permissions
└── Model Configuration

Context State
├── References
├── Compaction Boundaries
└── Known Usage

File State
├── Modified Files
├── Revisions
└── Checkpoints
```

提供事件前、事件后的状态切换。

状态引擎只能根据已经采集的信息进行还原。无法确定的状态明确显示为未知。

**Relations**

提供上游调用、下游结果、父子代理、历史继承、关联宿主和未决候选等关系。点击关联对象可以继续调查。

**Evidence**

保留原始记录查看能力，支持：

- JSON 格式化与原文切换。
- 多份证据之间的导航。
- 精确定位到 JSON 字段、内容块和文件片段。
- 复制位置及打开本地编辑器。
- 明确显示已遮盖、已投影和已失效的数据。

### 4.9 比较模式

「详情」直接显示差异。在「证据」「状态」「关联」中可临时查看比较，返回时恢复原来的阅读位置。

用户可以对任意可比较对象执行「设为比较基准」，之后继续选择其他对象。

```text
┌────────────────────────────────────────────────────┐
│ Compare                               Clear        │
├───────────────────────┬────────────────────────────┤
│ Baseline              │ Current                    │
├───────────────────────┼────────────────────────────┤
│ Run Command #12       │ Run Command #18            │
│ npm test -- price     │ npm test -- price          │
│ Exit Code      1      │ Exit Code      0           │
│ Duration    2.4s      │ Duration    1.6s           │
├───────────────────────┴────────────────────────────┤
│ Output Diff                                        │
│                                                    │
│ - Expected 0, Received 8                           │
│ + All tests passed                                 │
└────────────────────────────────────────────────────┘
```

首版支持同一任务中的工具参数、执行结果、结构化属性、已知模型配置和文件版本比较。

比较基准保留对应快照身份。刷新后不自动将基准替换为新版本的对象。

### 4.10 交互状态模型

工作台需要独立维护以下状态。

```typescript
interface IWorkbenchState {
    workspace: WorkspaceState
    viewport: ViewportState
    analysisRange: AnalysisRange
    selection: SelectionState
    filters: FilterState
    comparison: ComparisonState
    navigation: NavigationState
    layout: LayoutState
    focus: FocusState
}
```

明确各状态之间的交互契约。

| 用户操作 | 行为 |
|---|---|
| 缩放时间轴 | 改变可见范围，保留分析区间 |
| 框选分析区间 | 更新区间统计及关联视图 |
| 选择事件 | 所有相关视图定位当前对象 |
| 切换中央视图 | 保持当前对象及分析范围 |
| 查看筛选外的关联对象 | 临时显示目标和必要祖先，保留原筛选 |
| 设置比较基准 | 固定基准对象，当前检查器继续跟随选择 |
| 后退 | 恢复视口、筛选、选择、展开状态和阅读位置 |
| 切换独立时钟来源 | 仅同步已确认的对象关联 |
| 宿主关联异步完成 | 更新关联提示，保持当前焦点 |
| 刷新快照 | 只恢复能够唯一确认的对象，失效时明确提示 |

用户复制的分析链接以稳定入口和对象定位为基础。快照变化后无法准确定位时，提供失效提示，禁止定位到碰巧占据相同位置的其他对象。

### 4.11 搜索与命令系统

| 按键 | 行为 |
|---|---|
| Ctrl+K | 搜索命令、会话、活动和文件 |
| Ctrl+P、Ctrl+F | 分别定位会话搜索和当前页搜索（活动筛选或设置搜索） |
| Alt+1 至 Alt+4 | 切换对话、事件、文件、统计 |
| 方向键、Home、End | 在对话或事件树中逐行浏览和定位首尾，左右键折叠或展开执行段及事件分支 |
| Enter | 在列表中打开当前活动的检查器，在筛选框跳到下一项命中，配合 Shift 跳到上一项 |
| Esc | 关闭当前浮层或在筛选框恢复编辑前的查询 |

macOS 支持使用 Command 代替 Ctrl。

事件筛选支持简洁的查询表达式。

```text
type:tool
status:failed
duration:>2s
agent:reviewer
model:claude
file:price.ts
type:command status:failed
```

已注册的插件字段可以自动参与搜索、筛选和补全。搜索结果支持上下跳转、临时揭示被过滤的目标和恢复搜索前状态。

---

## 五、技术架构与首版实施计划

### 5.1 工程组织

保留 TypeScript、Node.js 和 pnpm，使用 workspace 管理工程。

```text
agent-insights/
├── apps/
│   ├── cli/
│   └── workbench/
│
├── packages/
│   ├── sdk/
│   ├── testing/
│   └── engine/
│       ├── core/
│       ├── storage/
│       ├── query/
│       ├── analysis/
│       └── plugin-host/
│
├── plugins/
│   ├── codex/
│   ├── claude-code/
│   ├── copilot/
│   └── ued/
│
├── examples/
│   └── my-agent/
│
└── docs/
```

首版只将三个边界作为独立公开发行目标。

- `@agent-insights/cli`，用户安装的启动器，提供 `ainsights` 命令并附首个应用版本。
- `@agent-insights/sdk`，第三方插件开发接口。
- `@agent-insights/testing`，插件验证和测试工具。

查询引擎、UI 组件、时间轴等先保持内部模块，减少不必要的包管理负担。

### 5.2 技术选型

| 子系统 | 技术 |
|---|---|
| 开发语言 | TypeScript，严格类型检查 |
| 运行时 | Node.js |
| 工程管理 | pnpm workspace |
| 工作台 | React、Vite |
| 状态管理 | Zustand，按独立状态域组织 |
| 基础交互 | Radix UI 提供页签、弹层、菜单、工具栏、提示和选项控件 |
| 命令与布局 | cmdk、react-resizable-panels |
| 时间轴 | Canvas 2D，[轨道布局与离线验证](../../apps/workbench/flame/README.md) |
| 事件树与表格 | TanStack Table 管理列和排序状态，TanStack Virtual 渲染可见行 |
| 只读差异 | diff、react-diff-view，补丁不完整或过大时保留原文 |
| 本地索引 | SQLite |
| 插件运行 | 独立 Node.js 进程 |
| 浏览器通信 | 同源 HTTP API，可在独立域名根路径反向代理 |
| 测试 | Node Test Runner、Playwright |
| 图标及主题 | `@phosphor-icons/react` 2.1.10、自定义设计令牌 |

优先复用成熟交互组件。工作台统一样式，保留时钟隔离、事件父子关系、筛选外定位、快照身份和比较基准等领域逻辑。

### 5.3 查询与存储

浏览器按需查询执行数据，避免一次接收完整 Trace。

```text
Workbench
    │
    ├── Discover Sessions
    ├── Open Trace
    ├── Query Timeline
    ├── Query Events
    ├── Query Relations
    ├── Inspect State
    ├── Read Evidence
    ├── Compare Objects
    ├── Aggregate Metrics
    └── Check Updates
```

服务层使用统一查询接口，不为不同 Agent 分别设计 HTTP 路由。

SQLite 保存可重建的分析索引、对象身份、必要摘要和关系信息。原始大文本、工具完整输出和大型文件内容按需读取。

缓存根据内存预算、数据大小和活跃引用管理。读取中的快照保持有效，旧快照不得借用新来源的内容。索引失效后能够从原始来源重新构建。

### 5.4 官方插件

| 插件 | 首版解析目标 |
|---|---|
| Codex | 线程、执行入口、历史边界、工具调用、执行事件、分叉、子代理、压缩和用量 |
| Claude Code | 会话、内容块、并行工具、乱序返回、子代理、文件历史、上下文压缩和用量 |
| [GitHub Copilot](../copilot.md) | SDK 事件与工作台本地会话、对话轮次、工具调用、权限请求、文件编辑及原始证据 |
| UED | 宿主会话、窗口日志、ACP、权限、历史重放、文件追踪和跨插件关联 |

VS Code 的 Copilot 和 Copilot CLI 共用 `copilot` 插件。宿主分别在 `COPILOT_HOME`（默认 `~/.copilot`）和 `VSCODE_USER_HOME`（默认 `Code/User`）下执行发现，在同一个插件目录展示 SDK 日志和 VS Code 本地聊天。会话入口、快照和证据定位始终绑定到发现该会话的数据根。工作台会话标识包含窗口存储路径，避免相同文件名跨工作区串联。

UED 插件继续解析窗口日志、宿主会话和文件追踪，为 Codex 与 Claude Code 提供可验证的关联记录。只有核实创建来源后，原生会话才显示 UED 客户端徽标。

每个官方插件均可在移出主仓库后，仅通过公开 SDK 和测试工具完成构建及验证。

### 5.5 实施路线

| 阶段 | 主要交付物 |
|---|---|
| 01 设计规范 | 领域术语、数据模型、对象身份、插件契约、交互规范及工作台高保真设计 |
| 02 数据内核 | Resource、Trace、Snapshot、Event、Span、关系图、证据及存储 |
| 03 插件系统 | SDK、插件宿主、生命周期、开发命令及外部示例插件 |
| 04 工作台基础 | 会话浏览器、布局管理、状态管理、命令系统、导航和主题 |
| 05 执行分析 | 时间轴、事件树、检查器、搜索与区间统计 |
| 06 官方插件 | Codex、Claude Code、Copilot、UED 及关联机制 |
| 07 深度分析 | 文件历史、状态检查、比较模式、对话视图和诊断 |
| 08 产品化 | 性能、隐私、跨平台验证、安装体验、开发文档和开源发布准备 |

在正式实施前完成架构设计和高保真工作台交互设计。先用合成数据验证典型调查流程，再进行完整工程开发。

各个阶段可以独立验证，首版发布以四个官方插件全部打通为条件。

### 5.6 核心验收案例

将评审中发现的真实反例转化为首版强制测试场景，使用合成数据复现原始结构和关联关系。

| 场景 | 验收结果 |
|---|---|
| Codex 两份物理日志 | 最新历史准确还原 669 条，排除已回退的 7 条 |
| Codex 三条并行命令 | 经过时间 1,710 ms，累计耗时 4,787 ms，不错误关联调用方 |
| Codex 合成的 5,000 项活动 | 默认显示 4 条主线发言，折叠段保留 17 项异常。能分别选择同毫秒消息，定位无时间戳的最终答复，并从对话和事件核对同一次失败 |
| Claude 同行四个工具 | 每个返回准确定位对应内容块 |
| Claude 六份相同用量 | 727 Token 仅计一次 |
| Claude 多次用量更新 | 保留变化过程及最终可信读数 |
| Copilot SDK 会话身份 | 首条事件须为 `session.start`，且 `data.sessionId` 与会话目录名一致。核验失败时标明原因并禁用入口 |
| Copilot 本地聊天 | 仅凭 VS Code 工作台记录即可打开会话。重放数组替换后只计最终卡片，编辑记录限定在同一窗口和会话 |
| Copilot 重复轮次标识 | 两轮对话使用相同的 `turnId` 时，各自的消息和调用仍归入对应轮次 |
| Copilot 工具执行 | 按 `toolCallId` 配对开始与完成事件，每次调用只计一次，保留两条记录的行号 |
| Copilot 权限请求 | 关联 `permission.requested` 和 `permission.completed`，保留请求与决定的证据 |
| Copilot 文件编辑 | 仅有 `fileEdits` 时确认涉及的文件路径，不推断修改前后的完整文件内容 |
| UED 历史恢复 | 一次原生执行、三次宿主展示、两次历史重放 |
| UED 重叠请求 | 589 个独立工具声明，六条保留双候选 |
| UED 计划续接 | 保留外层会话及两个内部原生会话身份 |
| 插件异步关联 | 旧快照结果不得写入当前任务 |
| 外部插件 | 无需修改内核、路由或前端即可完成安装和分析 |

### 5.7 性能与体验目标

使用统一的合成基准数据和固定测试环境进行测量。

- 支持至少 10 万个执行对象的 Trace。
- 已建立索引时，常规选择和检查器摘要更新以 P95 100 毫秒以内为目标。
- 时间轴持续平移和缩放以 60 FPS 为目标。
- 大型文件的解析、查询和原始证据读取均可取消。
- 运行中的会话更新不能打断当前阅读。
- 1366 × 768 分辨率、125% 缩放下，默认布局中至少能够完整阅读十行事件，浏览器测试使用 1093 × 614 的等效 CSS 视口。
- 同时验证 Windows、macOS 和 Linux 的路径、时间、文件定位及插件运行行为。

### 5.8 开源与安全

- 默认只监听本机回环地址，原始会话数据只读。个人服务器免登录，管理接口具有安装代码的权限，需限制工作台的访问范围。详见[部署与更新](../deployment.md)。
- 不默认上传会话、运行数据或分析结果。
- 敏感字段处理覆盖目录、活动、证据、搜索、诊断和索引。
- 第三方插件显式安装及启用，禁止自动执行来源目录中的代码。
- 使用独立合成样本进行测试和演示。
- 提供 SDK 参考、插件开发教材、示例工程和贡献指南。
- 分别维护各插件的解析教材、架构及开发文档，包括 [VS Code 本地聊天](../vscode-copilot.md)的快照和编辑记录。
- 项目采用 [MIT 许可证](../../LICENSE)，通过 npm 发行，官方插件可独立更新。

### 5.9 设计边界

本次重构允许完全重新设计数据结构、应用接口、目录组织和 UI，无需兼容旧项目的接口、链接、缓存、快照及离线回放格式。

首版支持个人本地和个人服务器，集中解决单次任务的深度执行分析和第三方 Agent 的便捷接入。跨会话对比、实时采集、团队协作、跨语言插件、自定义可执行 UI 及自由面板停靠留作后续演进方向。

最终形成三个能够长期独立演进的核心体系。

**Trace Engine** 负责准确还原和分析执行过程。

**Plugin SDK** 负责以稳定、低成本的方式扩展 Agent 能力。

**Workbench** 负责让用户高效地探索数据、检查状态、比较对象和定位问题。
