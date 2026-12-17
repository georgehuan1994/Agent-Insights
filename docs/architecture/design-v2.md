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

工作台不理解 Codex 的 Rollout、Claude 的消息块和 Copilot 的增量日志。分析引擎不需要知道 ACP 协议的具体方法。产品特有的语义和解析规则由插件实现。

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

以下为核心接口的设计形态，正式实现采用严格的判别联合与类型化标识。

```typescript
interface TraceEntity {
    id: EntityId
    kind: string
    actor?: ActorId
    evidence: EvidenceRef[]
    attributes?: Attributes
}

interface Event extends TraceEntity {
    type: "event"
    position: Position
    time?: TimePoint
}

interface Span extends TraceEntity {
    type: "span"
    start?: TimePoint
    end?: TimePoint
    duration?: Duration
    outcome?: Outcome
}

interface Observation extends TraceEntity {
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

关系独立保存关联依据。

```typescript
interface Relation {
    id: RelationId
    from: EntityId
    to: EntityId
    kind: RelationKind
    confidence: "confirmed" | "inferred"
    evidence: EvidenceRef[]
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
interface Measurement {
    metric: MetricId
    subject: EntityId
    value: number
    unit: Unit
    mode: "delta" | "cumulative" | "gauge" | "estimate"
    scope: MeasurementScope
    deduplicationKey?: string
    evidence: EvidenceRef[]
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
interface SourceProvider {
    discover(
        ctx: DiscoveryContext
    ): AsyncIterable<SessionDescriptor>

    open(
        ctx: OpenContext,
        entry: EntryPoint
    ): AsyncIterable<TraceBatch>
}
```

`discover` 负责快速列出入口，避免在会话列表阶段读取全部正文。

`open` 负责根据选定入口加载需要的全部资源，完成原生数据的还原。

```typescript
interface TraceBatch {
    actors?: Actor[]
    events?: Event[]
    spans?: Span[]
    observations?: Observation[]
    relations?: Relation[]
    artifacts?: Artifact[]
    revisions?: Revision[]
    measurements?: Measurement[]
    diagnostics?: Diagnostic[]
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
interface CorrelationKey {
    namespace: string
    version: number
    scope: string
    value: string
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
agent-insights

agent-insights plugin create my-agent
agent-insights plugin dev ./my-agent
agent-insights plugin check ./my-agent
agent-insights plugin install ./my-agent

agent-insights plugin list
agent-insights plugin enable my-agent
agent-insights plugin disable my-agent
agent-insights plugin remove my-agent
```

开发模式提供热重载、示例数据、插件日志、执行耗时、解析统计及契约错误定位。

`plugin check` 验证：

- 插件清单与 SDK 版本。
- 身份稳定性和重复标识。
- 前向引用和关系完整性。
- 证据有效性。
- 字段注册及指标聚合规则。
- 取消、异常和来源变更处理。

首版支持本地 TypeScript 插件开发及编译后的 npm 插件安装。第三方代码必须由用户明确启用并信任。插件在独立进程中运行，限制资源占用并隔离运行故障。

---

## 四、工作台与交互设计

### 4.1 整体工作台

保留三栏式专业分析工具布局。

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│ Agent Insights   ‹ ›   Bookshop / 修复运费 / Main      搜索  插件  设置    │
├────────────────┬─────────────────────────────────────────┬──────────────────┤
│ SESSIONS       │ EXECUTION OVERVIEW                      │ INSPECTOR        │
│                │                                         │                  │
│ 搜索会话       │     0s       5s       10s      15s   20s│ Run Command      │
│                │     ├────────┼─────────┼────────┼─────┤ │                  │
│ Agent    ▾     │ Turn █████████████████████████████████  │ × Failed         │
│ Client   ▾     │ Model███   ████      ████      █████    │ 2.41s            │
│ Project  ▾     │ Tool    ▪▪▪    ▪▪▪▪▪     ▪▪▪▪▪           │                  │
│                │ ▸ Subagents  3                          │ Details  State   │
│ ▾ Bookshop     │ ▸ Resources                             │ Related Evidence │
│                ├─────────────────────────────────────────┤                  │
│   修复运费     │ Events    Conversation    Files    Stats │ Command          │
│   Codex · UED  ├─────────────────────────────────────────┤ npm test         │
│                │ 筛选事件                 错误  工具  更多 │                  │
│   检查库存     ├─────────────────────────────────────────┤ Output           │
│   Claude CLI   │ Name                    Start  Duration │ Expected 0       │
│                │ ▾ Turn 1                 0.0s    24.8s  │ Received 8       │
│   订单重构     │   ├─ User Message                      │                  │
│   Copilot      │   ├─ Model               0.1s     3.2s  │ Exit Code        │
│                │   ├─ Read File           3.3s      31ms │ 1                │
│                │   ├─ Run Command     ×   4.0s     2.4s  │                  │
│                │   ├─ Apply Patch         7.0s     120ms │ Compare          │
│ UED 诊断       │   └─ Run Command     ✓   8.0s     1.6s  │ View Evidence    │
├────────────────┴─────────────────────────────────────────┴──────────────────┤
│ 本机只读    42 Events    3 Agents    2 Diagnostics          Snapshot #12    │
└─────────────────────────────────────────────────────────────────────────────┘
```

整体视觉采用专业开发工具风格。

- 高信息密度，减少无意义的留白和装饰性卡片。
- 使用清晰的面板边界与层级。
- 数值及标识使用等宽字体。
- 颜色表达对象类别及执行状态，同时保留图标和文本。
- 深色与浅色主题。
- 面板宽度和高度可调整，支持最大化、折叠和布局记忆。
- 支持键盘操作，窄屏采用抽屉和单面板导航。

首版提供稳定的默认布局及预设布局，不引入任意窗口停靠系统。

### 4.2 会话浏览器

左侧使用统一的 Session Explorer。

```text
SESSIONS

🔍 Search sessions

Agent      All                ▾
Client     All                ▾
Project    All                ▾

▾ Favorites

▾ Today
  ▾ Bookshop
    修复满额免运费边界
    Codex · UED

    检查优惠券逻辑
    Claude Code · Claude CLI

    调整订单测试
    Copilot · VS Code

▾ Yesterday

▸ Archived
▸ Subagents

──────────────────────────────
Diagnostics
  UED
```

用户可以按 Agent、客户端、项目、时间、状态和归档情况进行筛选。

来源标记只在能够确认时显示。存在多个执行入口时提供分支选择。独立的宿主诊断入口由插件能力注册，UED 默认打开窗口日志，并保留宿主会话与文件追踪。

### 4.3 时间轴

时间轴是执行分析的全局导航区域。

采用可折叠轨道分组。

```text
▾ Execution
    Turns
    Main Agent
    Models
    Tools

▸ Subagents                 3
▸ Permissions               2
▸ Files                     8
▸ Context                   2 Compactions
▸ Usage
▸ Host Observations
```

支持三类基本轨道。

| 轨道 | 用途 |
|---|---|
| Event Track | 离散事件、异常、提交、检查点 |
| Span Track | 模型调用、执行区间、并行操作及等待 |
| Counter Track | 上下文占用、累计用量及其他数值变化 |

时间轴提供缩放、平移、框选、聚焦、标记、轨道隐藏及顺序调整。

高密度事件使用分辨率相关的聚合绘制，缩放后逐步展开细节。聚合标记仍可进入具体事件列表。

用户可以在时间视图和顺序视图之间切换。独立时钟域分别显示，避免制造无法验证的跨来源时间关系。

### 4.4 事件浏览器

Events 是默认中央视图。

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

支持用户自定义列、排序、展开层级、定位上一个或下一个异常，以及按调用关系跳转。

上游调用方无法确认时，界面保留独立执行条目，并在关联面板中展示同期候选和缺少的依据。

### 4.5 对话视图

Conversation 从相同的执行图生成用户可阅读的交流过程。

- 展示用户输入和助手输出。
- 默认折叠工具过程与较长结果。
- 支持展开所属子代理活动。
- 分辨用户提交、系统发起和上下文续接。
- 点击任意内容定位相应执行对象。
- 从事件树跳转时自动展开目标所在的对话内容。

对话顺序允许与物理记录顺序不同。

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

比较能力作为首版正式功能。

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
interface WorkbenchState {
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

提供全局命令面板及结构化查询。

```text
Ctrl+K
```

支持搜索会话、执行对象、文件以及工作台命令。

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
│   ├── vscode-copilot/
│   └── ued/
│
├── examples/
│   └── my-agent/
│
└── docs/
```

首版只将三个边界作为独立公开发行目标。

- `agent-insights`，用户安装的应用。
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
| 时间轴 | Canvas 2D，自定义绘制和命中测试 |
| 事件树与表格 | TanStack Virtual，虚拟化渲染 |
| 本地索引 | SQLite |
| 插件运行 | 独立 Node.js 进程 |
| 浏览器通信 | 本机 HTTP API |
| 测试 | Node Test Runner、Playwright |
| 图标及主题 | Lucide、自定义设计令牌 |

工作台建立独立设计系统，统一颜色、字体、空间、面板、工具栏、菜单、树、表格和检查器组件。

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
| VS Code Copilot | 工作区索引、增量日志还原、响应片段、工具卡片、调用轮次、子代理、编辑检查点和用量 |
| UED | 宿主会话、窗口日志、ACP、权限、历史重放、文件追踪和跨插件关联 |

Copilot 首版完整覆盖教材研究的 VS Code 工作台本地会话。对 Agent Host、CLI 和云端会话能够识别类型及当前支持边界。

UED 保留独立诊断，同时为 Codex 与 Claude Code 提供可验证的关联记录。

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
| Claude 同行四个工具 | 每个返回准确定位对应内容块 |
| Claude 六份相同用量 | 727 Token 仅计一次 |
| Claude 多次用量更新 | 保留变化过程及最终可信读数 |
| Copilot 增量日志 | 还原 910 个响应片段、463 张工具卡片及独立的 169 项模型工具调用 |
| Copilot 两次测试 | 第一次失败、第二次成功，不重复统计被替换的卡片 |
| Copilot 文件检查点 | 准确还原指定边界前后的文件版本 |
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
- 1366 × 768 分辨率、125% 缩放下，默认布局中至少能够阅读八行事件。
- 同时验证 Windows、macOS 和 Linux 的路径、时间、文件定位及插件运行行为。

### 5.8 开源与安全

- 默认只监听本机回环地址，原始会话数据只读。
- 不默认上传会话、运行数据或分析结果。
- 敏感字段处理覆盖目录、活动、证据、搜索、诊断和索引。
- 第三方插件显式安装及启用，禁止自动执行来源目录中的代码。
- 使用独立合成样本进行测试和演示。
- 提供 SDK 参考、插件开发教材、示例工程和贡献指南。
- 保持现有四份产品教材独立，另行维护架构及开发文档。
- 首版发布前确定开源许可证和发行策略。

### 5.9 设计边界

本次重构允许完全重新设计数据结构、应用接口、目录组织和 UI，无需兼容旧项目的接口、链接、缓存、快照及离线回放格式。

首版集中解决单次任务的深度执行分析和第三方 Agent 的便捷接入。跨会话对比、实时采集、团队协作、跨语言插件、自定义可执行 UI、自由面板停靠及远程分析服务留作后续演进方向。

最终形成三个能够长期独立演进的核心体系。

**Trace Engine** 负责准确还原和分析执行过程。

**Plugin SDK** 负责以稳定、低成本的方式扩展 Agent 能力。

**Workbench** 负责让用户高效地探索数据、检查状态、比较对象和定位问题。
