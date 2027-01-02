# Agent Insights 插件开发教材

请使用配套的 CLI、[SDK](../../packages/sdk/index.ts) 和[测试工具](../../packages/testing/index.ts)。示例里的 `apiVersion: 2` 指插件协议，`version: "0.1.0"` 是示例插件自己的发行版本。

完成本教程后，可以让只保留任务快照的产品在工作台中显示活动、查询交错请求、核对工具结果、查看执行轨道和证据，并通过独立 JSON 补充日语。日志格式和事实判断由插件负责。宿主负责根目录、版本证据和发布，引擎负责关联、计量和查询，工作台负责阅读与选择。

## 第一章　运行示例

### 开发环境

Node.js 需要 22.23.2 或更高版本。若在源码仓库内工作，先安装依赖，运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.mjs plugin check ./examples/my-agent
node dist/cli.mjs plugin check ./examples/my-agent --bind archive=./examples/my-agent/archive
node dist/cli.mjs plugin dev ./examples/my-agent --bind archive=./examples/my-agent/archive
```

在仓库外，如果已安装配套 CLI，可以在空目录创建独立插件。以下章节均以这个新项目为例，命令在创建项目的父目录执行。

```sh
ainsights plugin create map-agent
ainsights plugin check ./map-agent
ainsights plugin check ./map-agent --bind archive=./map-agent/archive
ainsights plugin dev ./map-agent --bind archive=./map-agent/archive
```

检查命令会执行插件代码。只对可信源码使用 `check`、`dev` 和下文的本地测试。默认检查得到 1 个入口、16 条活动。显式绑定后得到 2 个入口、20 条活动。开发模式监听源码变化。修改合成数据后可手动刷新目录，结束时按 Ctrl+C。

### 第一次调试

打开“修复负坐标下的拾取偏移”，在“事件”里选择“平铺执行”，输入 `command:vitest`。两次命令相同，第一次执行失败，第二次成功。试试 `type:command status:success stage:回归`，还会找到并行执行的类型检查。文件页可比较 `src/grid.ts` 的修改前后版本。

这个来源记录了运行实例、起止和结果，没有记录三条命令各自的请求提交。使用 `executionDuration:>2s` 可以查执行耗时。仅凭运行记录无法得到请求响应时间 `duration:`。

打开“Batch preview”查看另一种记录形式。每个物理行是一批快照，每个 `tasks` 元素是一条载体。

| 证据 | 来源记录 | 映射结果 |
| --- | --- | --- |
| 第 1 行 `/tasks/0` | 渲染请求 A，目标 `render://atlas/sector-7` | 1 个提交，动作 `plugin.map-agent.render` |
| 第 1 行 `/tasks/1` | 检查请求 B，同一对象保存运行编号、失败输出和终止标记 | 1 个提交、1 次执行、1 份终回执 |
| 第 2 行 `/tasks/0` | A 的第 0 个响应分片 | 1 份部分回执 |
| 第 3 行 `/tasks/0` | A 的第 1 个响应分片，明确成功 | 1 份终回执 |

操作清单有 2 个操作，逐条时序有 4 条实体，平铺执行有 1 次尝试。请求成功率为 1/2，终回执覆盖率为 2/2。3 份交付中有 1 份中间结果。A 只提供远端 URI，宿主无须下载目标，也没有本机文件修改证据。

用 `action:plugin.map-agent.render file:sector-7 output:tiles-ready` 检查 A 的提交和最终结果。用 `command:terrain-check output:tiles-ready` 检查交错条件，结果应为 0。若运行仓库中的原版示例，插件 ID 为 `my-agent`，扩展动作相应改用 `plugin.my-agent.render`。

## 第二章　声明、发现和只读访问

### 包清单

`plugin create` 写入 `package.json`、`index.ts`、`fixtures/demo.log`、`archive/batch.log` 和 `ja.json`。保留生成器写入的 SDK 依赖。清单中控制入口的部分如下。

```json
{
  "name": "map-agent",
  "version": "0.1.0",
  "type": "module",
  "main": "index.ts",
  "agentInsights": {
    "id": "map-agent",
    "apiVersion": 2,
    "entry": "index.ts"
  }
}
```

默认导出调用 `definePlugin`，符合 `IPlugin`。声明中的 `id`、`version` 和 `apiVersion` 与包及市场信息一致。入口路径在插件包内。ID 以小写字母开头，可使用数字、连字符和分段点号。不要复用内置插件 ID。角色至少提供 `source` 或 `analyze` 中的一项。除生命周期函数外，清单和交付批次只放可序列化的普通数据。可选值不存在时省略字段。

### 最小数据源

下面是只读取消息的最小替代入口。假设每个 `.log` 文件的每一行包含一份 `{"text":"..."}`，与批次快照示例的输入不同。类型和辅助函数全部来自公开的 SDK。

```ts
import { definePlugin } from "@agent-insights/sdk";

export default definePlugin({
  id: "map-agent", name: "Map Agent", apiVersion: 2, version: "0.1.0",
  source: {
    async *discover(ctx) {
      for await (const file of ctx.files.glob("*.log")) yield ctx.session.fromFile(file)
    },
    async *open(ctx, entry) {
      const path = await ctx.files.resolve(entry)
      for await (const { value, ref } of ctx.jsonl(path)) {
        ctx.signal.throwIfAborted()
        yield ctx.events.message({
          role: "assistant", stage: "progress", text: value.text, evidence: ref,
        })
      }
    },
  },
})
```

完整的[批次快照插件](../../examples/my-agent/index.ts)按记录类型组织事实。发现阶段只读首批标题并返回 `ISessionDescriptor`。同一会话可包含多个 `IEntryPoint`，用 `preferred` 标明首选入口。用户标题用 `label: { raw: ... }`，生成名称用 `label: { message: { key: ... } }`。目录身份应取稳定来源标识，避免使用枚举位置、译文或列表排序。

### 读取服务

| 接口 | 用法 |
| --- | --- |
| `ctx.files.glob(pattern)` | 异步枚举当前授权根的文件。保留相对键 `key`、大小和修改时点 |
| `ctx.files.resolve(entry)` | 在入口所属根核验资源，取得相对键 |
| `ctx.jsonl(key)` | 逐物理行交付 `value`、`ref` 和 `endOffset`。适合追加日志 |
| `ctx.files.chunks(key)` | 对自定义分段格式逐块解压和解码。块可以断在 UTF-8 字符或记录中间 |
| `ctx.files.bytes`、`ctx.files.text`、`ctx.json` | 适合小文件或指定范围，整段返回会占用对应的内存 |
| `ctx.sqlite.openReadonly(key, sql, params)` | 通过只读查询获取已有索引，参数单独绑定 |
| `ctx.evidence(key)` | 为已经读取的资源取得宿主签发的版本与位置 |
| `ctx.signal.throwIfAborted()` | 尤其适合长批次、二次扫描和关联计算中的主动取消 |

附加根在清单声明 `roots: [{ id: "archive", required: false, purpose: { key: "archive" } }]`。访问时通过 `ctx.root("archive")` 获取独立的读取服务。未绑定时结果为空，只跳过归档部分。打开入口时使用 `ctx.root(entry.root ?? "default")` 取得原根，然后调用其 `files.resolve`。即使两个根的相对文件同名，也不能混用证据。

### 证据定位

每个 `IEntity` 持有 `IEvidenceRef[]`。从 `jsonl` 得到的证据包含根、资源版本、路径、行号、偏移和原始行。可以在保留原字段的前提下附加真实 JSON Pointer，例如 `{ ...ref, pointer: "/tasks/1" }`。物理行从 1 起，数组下标与解压后的字节偏移从 0 起。重放得到的逻辑路径用 `logicalPointer` 表达，不能借此访问文件。

普通活动可以没有证据。每条事实必须引用所属活动的至少一份证据。动态收集的证据为空时，保留能确认的活动，省略没有依据的事实。事实 `evidence: [0]` 表示使用该载体的第一份证据。B 的三个事实共享同一份证据，各自仍有独立 ID。换语言不会改变这些 ID。

### 登记会话图片

在打开会话时，用读取图片记录的同一个根调用 `root.image?.(entity.id, ref, value)`。产品适配层可直接调用 `ctx.image?.(entity.id, ref, value)`。每张图按展示顺序登记一次，`ref` 指向图片实际写入的物理记录，`value` 使用该字段原有的 Base64 字符串或图片数据 URL。多行 JSON 文档可省略行号。只有图片标记时省略 `value`，保留不可用占位。

只有明确的本机图片附件字段才能传入第四个参数 `"file"`，例如 `ctx.image?.(entity.id, ref, attachment.path, "file")`。宿主会核对[目录授权](../deployment.md#授权图片目录)。请在原始数据进入活动正文、摘要、属性和证据预览前剥离图片载荷和私有路径。不要从任意文本、网络地址或工具参数推断图片。

### 保留凭据周围的可读内容

从 `@agent-insights/sdk` 导入 `redactSecrets(text)` 处理完整文本，用 `redactValues(value)` 处理 JSON 对象、参数数组和嵌套字段。两者只替换可识别的凭据值。例如 `{ "env": { "PORT": "8080", "API_KEY": "〔内容已遮盖〕" } }` 保留了字段名、层级和普通变量。应先按原始位置拼接分片、回放编辑和核对关联，再处理展示文本，最后截取标题或摘要。不要用替换后的值确认两个原始参数相同。

## 第三章　还原一次操作

### 从一个任务开始

按顺序阅读[生成模板](../../examples/my-agent/index.ts)中的三个步骤。

1. `discover` 枚举授权根里的日志，只用首行填目录。没有绑定 `archive` 时可照常使用默认目录。
2. `open` 按选中的入口读取文件。外层循环逐行取证，内层循环遍历该行的 `tasks`。每个任务有独立的 JSON 指针。
3. `decode` 针对一个任务判断提交、运行和回执。遇到完整文件版本再生成修订，有真实用量再生成读数。最后在清单中声明工作台所需的字段、轨道和翻译。

先试着追踪 [batch.log](../../examples/my-agent/archive/batch.log) 第 1 行的 `/tasks/1`。活动 `check` 含三个事实，分别是 `call:B`、`run:runner-9` 和 `reply:check`。它们共同引用这条活动的第 0 份证据。第 2 行的 `progress` 虽然紧跟在 B 后面，原生请求号指向 A，所以仍属于 A。

### 定位一条坏任务

模板允许 `tasks: []`。每个任务必须提供非空的 `id`、`kind`、`title` 和整数毫秒 `time`。提供 `until` 时，结束时点不能早于开始时点。`open` 先判断数组，再把每个任务和它的证据交给 `checkTask`。

试着在合成日志第 2 行写入 `{"tasks":[null]}`。通过 `readPlugin` 查看 `source.format` 的 `args`，确认 `line: 2` 和 `pointer: "/tasks/0"`，再按 `root` 与 `path` 回到该文件。错误只携带位置和出错字段，避免复制任务正文。独立 Worker 会过滤插件提供的错误参数，工作台可能只显示格式错误。恢复日志后重新打开即可。

### 对象和顺序

`source.open` 是异步生成器，每次 `yield` 一个 `ITraceBatch`。批次可交付参与者、实体、文件、修订、关系、原生引用、测量和诊断。局部标识在同一入口和集合内唯一，事实 ID 在入口所有实体间唯一。批次之间允许引用晚到的对象。宿主收齐并通过校验后才原子发布。异常或取消时，上一份完整快照仍可读取。来源版本发生变化时，宿主可重新调用一次 `open`。解析状态在每次调用内初始化，成功后只发布一份完整快照。

小入口可以只交付一批。日志中有重复键、回退或并行请求时，先在产品内部收集候选，再交付已经确认的活动。后续批次可以补充独立活动和关系。不要重交同一个活动 ID 来更新它的事实。详见[四个产品的处理差异](sdk-interface-refactoring.md#四个产品的差异放在哪里)。

- `scope.stream` 确定来源流，`segment` 标识物理段，`history` 可选 `current`、`inherited`、`superseded`、`unknown`。默认查询只含当前历史。复制前缀的原始归属有明确依据时保留 `origin`。
- `sequence` 是来源顺序，不能代替因果关系。真实时点使用 `{ clock: "unix", ms: ... }` 等时钟坐标。没有时点的记录仍可使用顺序轴。
- `message.speaker` 和 `message.stage` 明确区分用户输入、补充、代理委派输入、助手进度、轮次结束与最终答复。无法确定时保留未知。仅对来源明确标出的镜像、分片、提醒、边界和元数据设置 `auxiliary`。
- 每个 `TFact` 只声明一种角色。模型提议 `proposal`、实际提交 `invocation`、运行实例 `execution`、宿主观察 `observation`、回执 `receipt` 和确认影响 `effect` 分开计数。仅凭卡片、用户输入或命令文本无法证实执行。

### 操作摘要与回执

命令使用 `action.kind: "command.run"` 和 `action.command.raw`，可提供 shell、工作目录、参数数组及公开的 `analyzeCommand` 解析结果。静态步骤属于意图。描述由谁提供、有什么作用，可用 `purposes` 的 `source` 和 `role` 说明。文件目标的 `basis` 区分实参、静态推导、提示和观测。扩展动作使用 `plugin.<id>.<name>`。

响应模型把提交、交付与结果分开。A 的提交声明 `response: { channel: "tool", coverage: "observable" }`。第一个分片使用 `stage: "partial"`、`part: 0`，最后一片声明 `stage: "completed"`、`finalForRequest: true`。部分回执不改变终回执覆盖率分子。命令实际运行时间取同钟有序的 `start` 与 `end`，来源提供的耗时原值和单位另存 `reported`。

例如，Claude Code 的 Bash 回执给出后台任务号并确认启动，后续通知报告任务失败。启动活动的 `status` 仍为 `"success"`。它携带的 `IReceiptFact` 只引用启动回执，阶段为 `"accepted"`，结果为 `"success"`。同一活动的 `IExecutionFact` 同时引用启动回执和失败通知，生命周期为 `"ended"`，结果为 `"failed"`。通知送达时间不能用来推算进程耗时。

`result.output` 保存原始输出，`result.outcome` 表示可核实状态。若需要简短说明，`result.summaries` 使用命名消息引用，其中至多一个短语可标为 `primary: true`。原始数据中的长文本、路径和代码按原文呈现，不能通过翻译文本推断成功或失败。

原文很长时，可以在组装活动时调用 `ctx.stage?.(row)` 暂存长字段。直接交付同一个活动，保留输出在回执上。宿主只识别本次解析中自己安装的访问器，插件不能自定义 getter 或把访问器移到其他对象。普通消息无需手工暂存。

### 关系和诊断

关系端点是带类型的引用。例如第 3 行确认回复 A。

```ts
const relation = {
  kind: "respondsTo", confidence: "confirmed", basis: "nativeReference",
  from: { type: "fact", id: "reply:complete" },
  to: { type: "fact", id: "call:A" },
} as const
```

| 关系 | 方向 |
| --- | --- |
| `submittedAs` | 提议 → 提交 |
| `executes` | 执行 → 提交 |
| `respondsTo` | 回执 → 直接请求，模型回执也可指向提议 |
| `produces`、`materializes` | 请求或执行 → 确认影响 → 文件修订 |
| `delegates` | 派发主体 → 已确认委派对象 |
| `observes` | 观察 → 被观察事实 |
| `sameAs` | 已确认的同一身份的不同载体，不能用来表示一次重试 |

已知目标的本地 ID 时使用 `relations`。仅知道原生键时，声明 `provides`、`consumes` 中的命名空间，涉及的事实携带 `identity`，`references` 提供 `targetRole` 和 `key`。键的命名空间、作用域和值均需保留，标识符相同但作用域不同的对象必须分开。缺失和歧义保留在诊断中。推断关系可辅助阅读，不能改变规范身份或成功率。

### 会话键和活动键

跨插件关联分两步进行。以任务来源和记录它的宿主为例，来源声明 `provides: ["batch.session", "batch.task"]`，宿主声明对应的 `consumes`。两边在会话的 `keys` 中提供 `{ namespace: "batch.session", scope: "", value: "demo" }`。工作区先核对会话键与声明方向，再用双方已发布的快照匹配活动。只知道来自同一个会话时，不能把其中的同名任务合并。

来源用 `{ namespace: "batch.task", scope: "demo", value: "A", version: 1 }` 标识提交事实。若宿主仅记录了对任务 A 的观察，宿主应使用自己的事实身份，通过 `references` 指向上述键并指定 `targetRole: "invocation"`。四元键的 `version` 默认为 1，改变键的解释方式时需要调整版本。观察不能另算一次提交。目录的 `origin` 与 `originKeys` 只用于有证据证明会话创建方的场合，单纯观察该会话时应省略。

### 文件、计量和分析器

真实文件变化分为资源 `artifacts`、影响事实和版本 `revisions`。基线和快照可单独查看。只有来源确实记录了变更时才使用 `kind: "change"`，并通过 `materializes` 连接证据。仅有请求路径时记录目标。

计量声明主体、范围、值、单位、模式和证据。示例的 `tokens.output` 是 `delta`，可求和。`cumulative` 取末值或同一范围的有效差值，`gauge` 取末值或极值，`estimate` 单独显示。更正需要来源保证的 `deduplicationKey` 和 `sourceOrder`。

分析器实现 `async *analyze(view, signal)`。通过 `await view.page("entities", 0, 50)` 等方式分页读取同一版本，输出只允许自身命名空间内的诊断和计量。每次交付都要引用已有实体并沿用真实证据。分析器不能重写事实、身份或关系。独立分析测试使用 `readAnalysis`。

## 第四章　工作台与独立补译

`contributes` 可声明字段、列、检查器、轨道和指标。列和检查器通过字段 ID 取值，例如 `stage` 从 `attributes.stage` 读取。对短标量字段显式启用 `searchable` 后，可以和操作条件组合查询。多行正文或结构化工具参数应使用相应事实字段。显示组件由工作台提供，插件不注入前端代码。

所有生成文案通过 `messages` 定义。声明项用局部键，独立语言包用带组件前缀的完整键。

```ts
const messages = {
  tests: {
    defaultMessage: "Test commands", args: {}, context: "Timeline track",
    translations: { zh: "测试命令" },
  },
}
const track = { id: "tests", type: "span", kind: "command", label: { key: "tests" } }
```

[独立日语包](../../examples/my-agent/ja.json)声明目标组件、版本范围和完整性。创建 `map-agent` 后，生成器将动作和语言键替换成新插件的命名空间。安装受信任的插件后可单独校验、安装这个 JSON，不需要重新构建插件。切换语言时，检查命令原文保持不变，轨道名称从“Test commands”变为“テストコマンド”。更多参数、复数和回退规则见[本地化指南](../localization.md)。

## 第五章　验证与安装

### 自动化测试

把下面的脚本放在已生成的 `map-agent` 旁边。测试进程与插件均需能解析配套的 `@agent-insights/sdk` 与 `@agent-insights/testing`。Node.js 22.23.2 可通过 `node --experimental-strip-types verify.mjs` 运行。

```js
import assert from "node:assert/strict"
import { readPlugin } from "@agent-insights/testing"
import plugin from "./map-agent/index.ts"

const sample = await readPlugin(plugin, "./map-agent/fixtures", {
  roots: { archive: "./map-agent/archive" }, entryId: "archive:batch.log",
})
assert.equal(sample.sessions.length, 2)
assert.equal(sample.trace.entities.length, 4)
assert.equal(sample.operations.length, 2)
assert.deepEqual(sample.issues, [])
assert.deepEqual(sample.unresolved, [])
```

测试每次只打开一个入口。若两个会话含同名入口，使用 `sessionId` 与 `entryId` 一起限定。建议另加缺少归档、重复身份、乱序交付、缺失关联、空结果和取消等合成样本。不要把私人会话打进仓库或最终安装包。

### 本机安装

```sh
ainsights plugin install ./map-agent --root ./map-agent/fixtures
ainsights plugin list
ainsights plugin enable map-agent --trust --bind archive=./map-agent/archive
ainsights language check ./map-agent/ja.json --installed
ainsights language install ./map-agent/ja.json
ainsights
```

先核对来源、代码和摘要，再执行 `enable`。需要绑定特定制品时附带 `--digest` 及已核对的值。安装新版本后，另行确认新制品。新加的命名根必须显式授权。只读服务约束资源读取，外部插件仍是以本机账户权限运行的代码。参见[插件安装与信任](../plugins.md)。

维护者可按[本地打包说明](../../CONTRIBUTING.md#本地打包)验证仓库外安装。[安装测试](../../tests/installation/install.test.ts)在独立目录安装 CLI、SDK 和测试工具，检查脚手架、TypeScript 编译、两个数据根的回放、查询、统计、独立语言包和浏览器中的证据定位。

### 常见问题

| 现象 | 检查项 |
| --- | --- |
| API 或版本不匹配 | 核对包的 `agentInsights`、默认导出和市场清单，使用匹配的 SDK 构建插件 |
| 归档没有出现 | 先在 `plugin check` 显式绑定 `archive`，核对本机环境和安装后授权是否一致 |
| 关系在收尾阶段失败 | 检查本地 ID、端点类型、方向和直接响应通道。没有确切本地目标时使用带作用域的原生键 |
| 证据无效 | 使用实际读取服务给出的 `ref`，核对资源版本、物理行和指针。不要用回放生成的虚拟行号冒充物理证据 |
| 有输出但没有执行耗时 | 核对是否存在真实运行实例与可比较的起止时点。单独的结果或上报耗时不足以构造执行条 |
| 补译没有生效 | 确认插件已受信任且启用，检查组件名、目标版本、占位符和 `language check --installed` 报告 |

插件只通过公开接口读取快照，派生索引由宿主管理。参阅[架构说明](README.md)了解操作归属、查询范围和统计口径。
