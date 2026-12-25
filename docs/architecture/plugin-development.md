# Agent Insights 插件开发教材

## 第一章　工作台与插件

Agent Insights 从本机日志还原一次任务。用户先在会话目录中选择任务，再通过对话和事件检查模型、工具、文件和证据。不同 Agent 保存这些材料的方式各不相同。插件负责识别原生格式，将有依据的事实交给工作台。

一次最小接入只需实现两个操作。`discover` 列出可供用户选择的会话。用户选择其中一个入口后，`open` 读取所需材料，依次交出解析结果。宿主负责启动插件进程、校验结果、建立查询索引和展示界面。

本书以关卡编辑器的网格拾取为例。地图工具用 TypeScript 将世界横坐标 `x` 转换为网格列号。每格宽 `32` 像素，`x = -33` 落在区间 `[-64, -32)`，应该选中第 `-2` 列。原实现用 `Math.trunc(-33 / 32)` 得到 `-1`，选中了右边一格。助手将取整方式改为 `Math.floor`，补充边界用例，再次运行同一条测试命令。插件需要保留两次执行的结果及其各自的日志位置。

### 开发环境

仓库要求 Node.js 22.23.2 或更高版本，依赖由 pnpm 管理。在仓库根目录执行以下命令。

```sh
pnpm install
pnpm build
node dist/cli.mjs plugin create grid-agent
node dist/cli.mjs plugin check ./grid-agent
```

`pnpm build` 生成命令行程序、Worker、SDK 和开发模板。`plugin create` 在当前目录新建项目，已有的同名目录会阻止创建。使用已安装的命令行程序时，可将后续命令中的 `node dist/cli.mjs` 替换成 `ainsights`。

```text
grid-agent/
├── package.json
├── index.ts
└── fixtures/
    └── demo.log
```

`package.json` 声明包名、插件标识和入口。`index.ts` 提供解析器及展示规则。`fixtures/demo.log` 保存示例日志，每个非空行是一条 JSON 记录。SDK 由命令行程序在构建时提供，运行模板无需先从公共仓库下载 SDK。

检查通过时，终端会报告插件名称、入口数量、活动数量和耗时。当前模板有一个入口、16 个活动。

### 第一次调试

```sh
node dist/cli.mjs plugin dev ./grid-agent --port 0
```

`--port 0` 让操作系统选择空闲端口。命令会输出本机地址并打开浏览器。附加 `--no-open` 可以保留终端地址并关闭自动打开浏览器的行为。开发工作台只载入当前调试的插件。

打开“修复负坐标下的拾取偏移”，切到“事件”，在默认的“操作清单”中找到两次 `vitest run grid`。分别选中两行，在检查器中核对正文与证据位置。切到“逐条时序”可对照原始顺序，点击层级视图按钮可检查活动归属。这两条命令来自合成日志，阅读示例无需安装 Vitest。

| 活动标识 | 耗时 | 结果 | 证据位置 |
| --- | --- | --- | --- |
| `first` | 2,390 毫秒 | 失败，`Expected -2, received -1` | `demo.log` 第 5 行 |
| `second` | 1,820 毫秒 | 成功，`6 passed` | `demo.log` 第 13 行 |

沿着两次运行之间的活动查看变更。第 11 行记录了 `src/grid.ts` 的取整修复，第 12 行记录了 `tests/grid.test.ts` 新增的五个边界用例。第二次运行期间还启动了 `tsc --noEmit`，可以在时间线上看到两个命令的重叠区间。

将 `index.ts` 内的会话标题改为“网格拾取回归测试”并保存。开发命令会重建模块、核对目录并通知工作台刷新。打开新入口查看新版本。先前打开的快照仍记录原来的分析结果。修改日志样本后可以手动刷新目录。按 `Ctrl+C` 结束开发进程。

## 第二章　清单与入口

### 包清单

生成器创建的包使用 ES 模块。下面是本例的清单。

```json
{
  "name": "grid-agent",
  "version": "0.1.0",
  "type": "module",
  "main": "index.ts",
  "agentInsights": {
    "id": "grid-agent",
    "entry": "index.ts"
  },
  "dependencies": {
    "@agent-insights/sdk": "^0.1.0"
  }
}
```

`agentInsights.entry` 指向包内入口文件。省略时依次查找 `main` 和 `index.ts`。`agentInsights.id` 省略时，命令行使用去掉 npm 作用域的包名。例如，`@example/grid-agent` 对应 `grid-agent`。插件默认导出的 `id` 必须与安装标识相同。

命令行接受以小写英文字母开头、由小写字母、数字、点和连字符组成的标识。长度不超过 100 个字符，末尾不能是点。`codex`、`claude`、`copilot` 和 `ued` 留给内置插件。发布后的标识参与入口定位，升级版本时应保持稳定。

### 最小数据源

下面的完整示例适用于只记录用户与助手对话的 Agent。若要单独练习，可以再执行 `node dist/cli.mjs plugin create chat-reader`，将 `chat-reader/index.ts` 和 `chat-reader/fixtures/demo.log` 分别替换为下面两段内容。

```typescript
import { definePlugin } from "@agent-insights/sdk";

export default definePlugin({
    id: "chat-reader",
    name: "本地对话",
    version: "0.1.0",
    apiVersion: 1,
    source: {
        /** 将每个日志文件登记为一个独立会话
         * @param ctx 当前来源提供的读取服务
         */
        async *discover(ctx) {
            for await (const file of ctx.files.glob("*.log")) {
                yield ctx.session.fromFile(file);
            }
        },

        /** 将日志行还原为带证据的对话消息
         * @param ctx 当前来源提供的读取服务
         * @param entry 在目录中选定的入口
         */
        async *open(ctx, entry) {
            const path = await ctx.files.resolve(entry);
            for await (const { value, ref } of ctx.jsonl(path)) {
                const role = value?.role;
                if (role !== "user" && role !== "assistant") continue;
                if (typeof value.text !== "string") continue;
                yield ctx.events.message({ role, text: value.text, evidence: ref });
            }
        }
    }
});
```

```jsonl
{"role":"user","text":"关卡编辑器每格宽 32 像素，为什么点在 x = -33 时会选中第 -1 列？"}
{"role":"assistant","text":"Math.trunc 向零截断得到 -1。用 Math.floor 向下取整，结果才是 -2。"}
```

执行 `node dist/cli.mjs plugin check ./chat-reader`，预期得到一个入口和两个活动。`async *` 声明异步生成器，`yield` 每次交出一项结果。`discover` 交出 `ISessionDescriptor`，`open` 交出 `ITraceBatch`。宿主会合并各批次并检查完整追踪。

`ctx.events.message` 接收必填的 `role`、`text`、`evidence` 和可选的毫秒时刻 `time`，生成 `message.user` 或 `message.assistant` 等类别。辅助函数使用证据路径、行、块和指针构造标识。一个物理行中有多条消息时，必须为每条消息补充不同的定位信息。

### 插件声明

`definePlugin` 接收 `IPlugin` 对象，模块以默认导出返回该对象。下表中带 `?` 的字段可以省略。

| 字段 | 含义 |
| --- | --- |
| `id`、`name` | 稳定的机器标识与工作台显示名 |
| `version`、`apiVersion` | 插件自身的语义版本和 SDK 契约版本，当前契约版本为数字 `1` |
| `source?` | 实现 `discover(ctx)` 和 `open(ctx, entry)` 的数据源 |
| `analyze?` | 读取已构造的追踪，返回包含 `measurements` 或 `diagnostics` 的对象，可异步返回 |
| `contributes?` | 字段、指标、轨道、列和检查器声明 |
| `provides?`、`consumes?` | 插件提供或使用的关联键命名空间数组 |
| `diagnostic?` | 当前插件是否提供独立的宿主诊断数据 |

`source` 和 `analyze` 至少提供一个。兼具两者时，插件在自己的数据源完成还原后对副本执行分析。只有 `analyze` 的插件可以参与其他来源的分析。主快照发布后，宿主在独立进程中交给每个分析器一份已遮盖的追踪副本，只接收新增的计量和诊断。分析失败会在对应版本显示诊断，原始活动仍可阅读。独立分析器应能处理空追踪。

### 会话和执行入口

会话是 Agent 自己定义的连续交流身份。一次会话可以包含多个分支。入口代表用户本次选择查看的分支。一个入口可以同时读取主日志、历史前缀、子代理和备份文件。

| `ISessionDescriptor` 字段 | 说明 |
| --- | --- |
| `id`、`title` | 来源内唯一的会话标识和目录标题 |
| `entries` | 执行入口数组，无法消解冲突时可以为空 |
| `preferred?` | 已核实的默认入口 ID，必须出现在 `entries` 中 |
| `workspace?`、`client?` | 工作区和有依据的发起客户端 |
| `updatedAt?`、`archived?` | 最近活动的毫秒时间戳和归档标记 |
| `parent?` | 父会话 ID |
| `diagnostic?` | 诊断目录分类，可取 `window`、`session` 或 `files` |
| `keys?` | 用于发现关联会话的键 |
| `origin?`、`originKeys?` | 能确认的创建来源，以及适用的会话键子集。省略子集时使用全部会话键 |
| `notice?` | 入口缺失、冲突的原因或选择分支的提示 |

每个 `IEntryPoint` 有必填的 `id`。可选的 `title` 是分支名，`resource` 是相对数据根的文件路径，`data` 保存额外的解析参数。目录发现和入口解析可能在不同进程运行，插件应把可序列化的定位数据放在入口中。

例如，一条线程的两份日志分别为 `base.log` 和 `retry.log`。仅当索引明确指向后者时，才把 `retry` 标成默认入口。

```typescript
yield {
    id: "grid",
    title: "修复负坐标下的拾取偏移",
    entries: [
        { id: "base", title: "初始历史", resource: "base.log" },
        { id: "retry", title: "回退后继续", resource: "retry.log" }
    ],
    preferred: "retry"
};
```

## 第三章　资源与证据

### 读取服务

`IPluginContext` 是宿主传给两个入口函数的上下文。数据根目录由运行配置提供。开发和检查默认使用插件下的 `fixtures`。开发者也可以执行 `node dist/cli.mjs plugin check ./grid-agent --root ./grid-agent/fixtures`，显式选择同一目录。

以内置的 [`copilot` 插件](../copilot.md)为例，应用启动时分别为 SDK 和 VS Code 用户目录创建只读服务。插件通过 `ctx.files.glob("session-state/*/events.jsonl")` 枚举 SDK 日志，核对 `session.start` 和目录名。工作台本地聊天按窗口配对会话文件、索引和编辑状态。集成测试启动应用前，将 `COPILOT_HOME` 与 `VSCODE_USER_HOME` 分别指向临时目录，避免读取真实会话。

| 服务 | 结果 |
| --- | --- |
| `ctx.files.glob(pattern)` | 异步枚举文件，例如 `sessions/**/*.jsonl`。每项资源有相对路径 `key`、文件名 `name`、字节数 `size`、毫秒修改时间 `mtime` |
| `ctx.files.resolve(entry)` | 核验单文件入口并返回相对路径 |
| `ctx.files.text(path, maxBytes?)` | UTF-8 文本，支持 `.zst` 自动解压和字节前缀采样 |
| `ctx.files.bytes(path, maxBytes?)` | 文件原始字节，结果为 `Uint8Array` |
| `ctx.files.chunks(path, maxBytes?)` | 按需交付 `Uint8Array` 块，自动解压 `.zst`，可限制解压后字节数。块可以落在字符或记录中间 |
| `ctx.json(path)` | 解析完整 JSON 文档 |
| `ctx.jsonl(path)` | 按物理行提供 `value`、`ref` 和 `endOffset` |
| `ctx.sqlite.openReadonly(path, sql, params?)` | 以只读方式执行 `SELECT` 或以 `WITH` 开始的查询，参数数组只含字符串或数字，返回行对象数组 |
| `ctx.signal` | 取消信号，长循环可定期调用 `throwIfAborted()` |
| `ctx.stage?.(entity)` | API 1 在 `open` 中可提前暂存仍需配对的可变活动。后续可继续补写字段，最终仍要通过 `yield` 提交 |
| `ctx.session.fromFile(file)` | 使用资源键生成一个单入口的会话 |
| `ctx.events.message(message)` | 生成包含一条消息的追踪批次 |

路径采用相对数据根的正斜线格式。直接使用枚举得到的 `file.key` 可以减少路径拼接错误。SQLite 索引中的绝对路径应与已枚举的文件核对。查询值通过参数传递，例如 `await ctx.sqlite.openReadonly("index.sqlite", "SELECT title FROM sessions WHERE id = ?", [entry.id])`。

文件服务单次读取上限为 256 MiB，压缩文本的解压结果也受限制。`jsonl` 逐块读取并按行交付，支持跨块 UTF-8、串接的 Zstd 帧和提前结束。`chunks` 适用于自定义分段格式。解析 UTF-8 文本时请使用 `TextDecoder` 的流式模式。`bytes`、`text` 和 `json` 会在返回前组装指定范围的完整内容，适合小文件和前缀采样。

目录发现阶段适合采样标题和客户端，完整解析留给用户选定的入口。处理无效 JSON 时要区分数据错误和可选索引缺失，避免把损坏的日志描述成空会话。宿主可将未换行的残缺末行记录为诊断，其他行格式错误或无效的压缩帧会中断本次读取。大循环可检查 `ctx.signal.throwIfAborted()`，退出 `for await` 会释放本次迭代的读取资源。

API 2 通过批次提交，宿主在校验副本后自行处理长字段。建议按解析进度交付小批次，只为未解决的引用保留必要状态。一次性把完整日志组装成一个大批次会同时占用插件对象和宿主副本的内存。资源边界、进度与故障语义见 [M3 大入口资源控制](m3-resources.md)。

### 证据定位

`IEvidenceRef` 保存一个结果的出处。`path` 是必填相对路径。`line` 从 1 开始，`block` 从 0 开始，`offset` 是原始记录在解压后内容中的起始字节位置。`ISourceLine.endOffset` 是包含换行符的排他结束位置。中文 UTF-8 字节数与 JavaScript 字符串长度可能不同。

`pointer` 指向 JSON 内部字段，`label` 说明证据用途。`raw` 保存允许展示的内容。`projected` 标明只保留了部分字段，`masked` 标明有敏感值被遮盖。含有思考内容、注入指令、令牌或图像数据时，应在插件内先提取可公开的最小内容，宿主还会进行遮盖处理。

假设第 38 行第一个块是内部思考，第二个块才是工具调用。展示工具时仍使用下标 `1`。

```typescript
const evidence = {
    ...ref,
    block: 1,
    pointer: "/message/content/1",
    label: "调用声明",
    raw: JSON.stringify({ id: block.id, name: block.name }),
    projected: true
};
```

一次工具执行可能有两份证据。第一份定位声明块，第二份定位结果块。只有在执行流、协议和调用 ID 均吻合时，才把对应结果附到调用上。重复标识和缺失键应保留诊断。

## 第四章　执行追踪

### 对象和顺序

`ITraceBatch` 包含七个可选数组。`actors` 登记执行者，`entities` 登记活动，`relations` 连接对象，`artifacts` 和 `revisions` 保存文件及版本，`measurements` 保存度量，`diagnostics` 记录数据缺口。跨批次的前向引用会在还原完成后统一校验。

`IActor` 用 `id`、`name`、可选的 `role` 表示参与者。主代理与子代理各自拥有执行流。两个代理碰巧使用相同的工具调用 ID 时，应把执行流身份纳入本地对象键。

`IEntity` 表示插件从选定入口还原的一条活动记录。例如，命令从启动到退出是一段区间，宿主回放这次执行的结果时会产生一条观察记录。统计命令执行次数时只计一次。

| `IEntity` 字段 | 说明 |
| --- | --- |
| `id` | 入口内稳定的对象标识，重复读取相同材料时保持一致 |
| `type` | `event` 表示离散事件，`span` 表示区间，`observation` 表示宿主对原生执行的观察 |
| `kind`、`title` | 语义类别和可读标题。常见类别包括 `turn`、`model`、`tool`、`command`、`agent`、`file`、`permission`、`context`、`compaction` |
| `titleMessage?`、`previewMessages?` | 标题的翻译引用与按展示顺序排列的预览短语，分别使用 `ILocalizedMessage` 和 `IPreviewMessage[]` |
| `sequence` | 整数展示顺序，允许与时间先后不同 |
| `actor?` | 执行者 ID |
| `start?`、`end?`、`duration?` | 时刻或起点、终点、明确报告的耗时，单位均为毫秒 |
| `clock?` | 时钟域，有时间戳时缺省为 `unix`。相对时钟应单独命名 |
| `outcome?` | `success`、`failed`、`cancelled`、`denied`、`pending` 或 `unknown` |
| `phase?` | 观察阶段，可取 `live`、`replay`、`restore` 或 `unknown` |
| `text?`、`attributes?` | 正文及结构化属性，例如 `input`、`output`、`command`、`exitCode`、`model`、`path` |
| `keys?`、`evidence` | 可选跨来源键和必填证据数组 |

`grid-agent` 采用日志中的 `id` 作为活动标识。根活动 `grid` 包含两次 `vitest run grid`。它们的标识分别是 `first` 和 `second`，因此可以独立选择。若按命令文字生成标识，第二次运行就会与第一次冲突。

`sequence` 负责排列记录。只有可核对的时刻才应写入 `start` 和 `end`。并行命令耗时求和得到累计工作量，最晚结束与最早开始之差得到覆盖区间。两种结果可以同时成立。

### 关系和诊断

`IRelation` 的 `from` 和 `to` 分别引用起点和终点的活动或文件标识。`kind: "contains"` 表示归属，方向从上级指向下级。`confidence` 的值为 `confirmed` 或 `inferred`。确认的归属用于组织事件树。关系可附带独立的 `evidence`，也可以由关联的活动提供依据。

`IDiagnostic` 只有 `message` 必填。`entity` 指向相关活动，`severity` 可以是 `info`、`warning` 或 `error`。`candidates` 保存候选对象 ID 数组，`evidence` 保存诊断证据。多个未完成调用都覆盖某条命令时，可以列出候选并保留独立的命令活动。仅凭时间重叠无法确认调用方。

### 文件版本

`IArtifact` 用 `id` 和 `path` 登记被分析的文件。这里的 `path` 是 Agent 操作的工作区路径。证据中的 `path` 仍指向记录这些操作的日志。一次追踪中，同一文件只需登记一次。

每个 `IRevision` 都要提供自身的 `id`、文件标识 `artifact` 和引起该版本的活动标识 `entity`。`before`、`after` 和 `patch` 分别表示修改前内容、修改后内容和局部差异。只保存统一补丁的日志可以仅填 `patch`。空字符串表示已知空文件，省略表示内容未知。

`epoch` 表示版本的位置，`checkpoint` 标识检查点，`active` 表示当前是否生效，`evidence` 提供版本依据。执行失败、被撤销或缺少基线时，插件应保留已知事实。当前工作目录可能已经多次变化，不能据此补写历史文件。

## 第五章　计量与展示声明

### 读数口径

一条 `IMeasurement` 需要 `metric`、`subject`、`value`、`unit`、`mode`、`scope`。它们分别表示指标标识、所属活动 ID、有限数值、单位、读数口径和统计覆盖范围。可选的 `deduplicationKey` 用于识别同一份读数，`evidence` 用于追溯来源。

| `mode` | 典型读数 | 处理方式 |
| --- | --- | --- |
| `delta` | 一次模型响应的输出 Token | 在同一范围内去重后可相加 |
| `cumulative` | 当前线程到此刻累计使用的 Token | 通常取末次值 |
| `gauge` | 压缩后的上下文占用 | 查看当前值或最大值 |
| `estimate` | 客户端估算的费用 | 保留估算范围和计价依据 |

工作台按覆盖范围、指标、单位和口径分组。在组内，同一个去重键保留最后提交的读数。省略去重键时，每条读数分别保留，再按指标声明的规则汇总。插件要在提交前确认读数的时间含义。

一条模型消息分六行保存，六行都报告输出 727 Token。插件可将这六行归入同一模型对象，保留全部证据，只提交一次 `tokens.output`。若同一消息的读数从 0 更新为 353，应同时保留变化过程和采用末次读数的依据。主代理汇总和子代理明细可能覆盖同一批请求，应分别说明范围。

### 工作台声明

插件将展示需求放在 `contributes` 中。以下片段可以放入 `definePlugin` 的参数对象。活动通过 `attributes.stage` 提供阶段，模型通过 `measurements` 提供输出 Token。

```typescript
contributes: {
    fields: [
        { id: "stage", type: "string", title: "阶段", searchable: true, sortable: true }
    ],
    columns: [
        { id: "stage-column", field: "stage", title: "阶段" }
    ],
    inspectors: [
        { id: "stage-panel", title: "执行阶段", type: "properties", fields: ["stage"] }
    ],
    metrics: [
        { id: "tokens.output", title: "输出", unit: "token", mode: "delta", aggregation: "sum" }
    ],
    tracks: [
        { id: "tests", title: "测试命令", type: "span", kind: "command" },
        { id: "output", title: "输出量", type: "counter", metric: "tokens.output" }
    ]
}
```

每组声明各自要求唯一的 `id` 和可读的 `title`。五类声明均为可选数组。

| 数组 | 字段与约束 |
| --- | --- |
| `fields` | `id` 对应 `attributes` 的完整键。`type` 可选 `string`、`number`、`integer`、`boolean`，可选标记 `searchable` 与 `sortable` 描述检索和排序能力 |
| `columns` | `field` 引用已注册字段 |
| `inspectors` | `fields` 数组引用已注册字段。`type` 可选 `properties`、`json`、`code`、`markdown`、`diff`、`terminal` 或 `table` |
| `metrics` | `unit` 与 `mode` 应与读数一致。`aggregation` 可选 `sum`、`last`、`max` 或 `none`，只有 `delta` 可声明 `sum` |
| `tracks` | `type` 为 `event` 或 `span` 时用 `kind` 选择活动。`counter` 用 `metric` 绑定已注册指标 |

插件提供声明和可序列化的数据，组件由工作台渲染。检查器没有执行插件前端脚本或修改页面 DOM 的入口。

### 操作摘要与回执

有完整文件路径时，将它放在活动的 `attributes.path` 中。命令活动用 `kind: "command"` 和 `attributes.command` 保留原文。若日志把命令和用途保存在同一个请求里，可一并保留 `attributes.input.command` 和 `attributes.input.description`。工作台优先解释能确认的操作，无法可靠解析时才引用同一请求的用途说明。日志明确截断命令时，应标记 `attributes.commandTruncated: true`。

通过 `IPlugin.translations` 声明词典，在活动的 `previewMessages` 中引用短语。以下示例取自 Claude Code 搜索回执的两个计数。每个短语只引用一项事实，原始输出仍保留在回执中。

```ts
import type { IPreviewMessage } from "@agent-insights/sdk";

const previewMessages: IPreviewMessage[] = [
    { key: "matchedFiles", defaultMessage: "{count} 个文件", args: { count: 4 } },
    { key: "matchedItems", defaultMessage: "匹配 {count} 项", args: { count: 12 }, primary: true }
];
```

当宿主已核实请求和回执的唯一配对时，“操作清单”用 `primary: true` 指定的短语显示主结果“匹配 12 项”。展开后可见“4 个文件 · 匹配 12 项”。一条回执最多标记一个主结果。配对依据和执行状态仍分别由来源记录与 `outcome` 提供。给这些短语增加其他语言时，只需补充[语言包的消息键](../localization.md#翻译事件与工具回执)。

## 第六章　跨插件关联

### 会话键和活动键

当一个宿主通过 ACP 调用外部 Agent 时，原生执行日志与宿主展示记录可能分别保存。工作台分两步关联。会话键先限定可查询的目录范围，活动键再核对某个声明、返回或展示对象。

`ICorrelationKey` 包含 `namespace`、`scope`、`value` 和可选的 `version`。缺省版本为 1。四项都相同才是同一键。提供者在插件清单的 `provides` 中列出命名空间，使用者在 `consumes` 中声明所需命名空间。

下面是一组可以同时出现在两侧的键。其值全部来自合成日志。

```typescript
const sessionKey = {
    namespace: "claude.session",
    scope: "",
    value: "123e4567-e89b-42d3-a456-426614174010"
};

const toolKey = {
    namespace: "claude.tool",
    scope: sessionKey.value,
    value: "toolu_grid_01"
};
```

会话描述符的 `keys` 包含 `sessionKey`，工具活动的 `keys` 包含 `toolKey`。宿主的多条展示记录可以携带同一 `toolKey`，它们应标记为 `observation`。首次显示可使用 `live`，历史重放使用 `replay`，恢复时使用 `restore`。重复显示一条结果不会产生新的原生工具执行。

原生插件还提供 `claude.message`、`codex.session`、`codex.message`、`codex.tool` 和 `codex.item`。同一字符串出现在不同命名空间时仍属于不同种类的标识。多个原生执行都能匹配时，工作台会保留歧义。

### 来源标注

`client` 保存原生文件中能确认的客户端。宿主若能证明某个会话由自己创建，可以提交 `origin` 和 `originKeys`。只有多个来源一致或只有一个明确来源时，目录才采用该来源名。加载历史会话或观察到一次执行，不足以确认创建者。

检查器可以先显示本地证据，等关联方完成解析后再显示对应记录。数据刷新时需要重新核对关联，旧快照继续保留原有内容。

## 第七章　验证与排障

### 自动化测试

在仓库根目录生成的 `grid-agent` 中创建 `index.test.ts`。以下示例使用工作区提供的 `@agent-insights/testing` 包。独立发布的项目需要将该包和测试运行器作为开发依赖。

```typescript
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.js";

test("网格拾取测试保留失败、重试及各自的物理位置", async () => {
    const root = fileURLToPath(new URL("./fixtures", import.meta.url));
    const { sessions, trace } = await readPlugin(plugin, root);
    assert.equal(sessions.length, 1);
    const runs = trace.entities.filter(item => item.title === "vitest run grid");
    assert.deepEqual(runs.map(item => item.outcome), ["failed", "success"]);
    assert.deepEqual(runs.map(item => item.evidence[0]?.line), [5, 13]);
    assert.match(runs[0]!.text!, /Expected -2, received -1/);
    assert.match(runs[1]!.text!, /6 passed/);
});
```

```sh
node --import tsx --test grid-agent/index.test.ts
node dist/cli.mjs plugin check ./grid-agent
```

`readPlugin(plugin, root, entryId?)` 在当前 Node.js 进程内运行插件，返回 `sessions` 和已合并的 `trace`。省略入口时只打开首个可用入口。多分支样例应为每个入口单独编写断言。测试工具还导出 `context`、`emptyTrace`、`merge`、`validatePlugin`、`validateSessions` 和 `validateTrace`，便于分步骤检查。

`plugin check` 使用独立进程重复发现目录、打开每个样例入口并比较活动标识序列，随后验证取消路径。它会检查契约版本、引用、证据位置及展示声明。它不能证明业务配对正确，也不会替代 TypeScript 类型检查。建议额外构造乱序返回、同键冲突、重复用量、缺少备份、部分写入和敏感字段样例。

### 常见错误

| 现象 | 检查方法 |
| --- | --- |
| 插件身份已变化 | 比对清单 `agentInsights.id`、包名与默认导出的 `id` |
| 没有可解析的示例入口 | 检查 `--root`、`glob` 模式、会话过滤和 `entries` |
| 对象标识重复或不稳定 | 核对执行流、物理位置、原始块下标，避免使用随机数或当前时间生成 ID |
| 关系引用未知对象 | 检查所有批次合并后两端对象是否都存在，特别留意被过滤的内部块 |
| 未注册的展示字段 | 核对列和检查器引用的完整字段名 |
| 证据位置无效 | 确认文件路径相对数据根、行号从 1 开始、块下标从 0 开始 |
| 分析期间来源持续变化 | 在静止的合成样本上复现。宿主会在解析期间检测到变化时重读一次 |
| 插件进程异常退出或超时 | 缩小测试数据，排查无限递归、过大的中间数组和过量重复证据 |

## 第八章　安装与发布

### 本机安装

```sh
node dist/cli.mjs plugin install ./grid-agent
node dist/cli.mjs plugin list
node dist/cli.mjs plugin enable grid-agent --trust
node dist/cli.mjs --no-open
```

安装命令读取包清单、打包模块并记录 SHA-256 摘要。新安装的第三方插件默认禁用。启用时，`--trust` 表示用户已经审阅并信任插件代码及其依赖。启用后，正在运行的工作台会重新读取安装清单。使用已安装的应用时，可将 `node dist/cli.mjs` 换成 `ainsights`。

`plugin dev` 和 `plugin check` 都会立即执行所指定的插件。`readPlugin` 还会在测试进程内直接运行代码。只对可信代码执行这些命令。独立 Worker 提供故障隔离和资源限制，插件代码仍具有本机账户权限。SDK 的路径约束只覆盖经由 SDK 发起的资源读取。

CLI 从目录安装时，默认读取原项目的 `fixtures` 目录。安装或启用时可通过 `--root` 指定真实的数据目录。安装的模块是构建时的副本，编辑原项目后可继续用开发命令调试。正式更新时运行 `ainsights plugin update grid-agent ./grid-agent`，旧版继续工作，核对新版后运行 `ainsights plugin confirm grid-agent --trust`。

```sh
node dist/cli.mjs plugin disable grid-agent
node dist/cli.mjs plugin remove grid-agent
```

禁用会保留安装信息。移除会删除清单项和校验通过的受管模块，原项目和用户数据保留。默认配置目录为 `~/.agent-insights`，可用 `AGENT_INSIGHTS_HOME` 覆盖。`plugins.json` 保存安装状态，`plugins` 目录保存编译后的模块。模块内容改变时，原有信任失效。

### npm 包

独立插件可以将 TypeScript 编译为 ES 模块，再将 `main` 和 `agentInsights.entry` 都指向发布包中实际存在的文件，例如 `dist/index.js`。插件只应依赖公开 SDK，测试代码单独依赖测试工具。发布前检查打包清单，排除真实会话、用户配置、备份和任何凭据。

安装已发布的插件时，将 `plugin install` 的目录参数替换为实际包名或带版本的包名，并用 `--root` 明确指定本机数据根。命令行使用 npm 下载到临时目录，禁用安装脚本，随后把入口及可打包依赖构建为单个模块。需要安装脚本、原生二进制或运行时额外资源的依赖应先单独验证。npm 包缺省数据根为配置目录内的 `data/<插件标识>`，不会自动复制发布包里的用户数据。

网页与 CLI 的市场安装、离线导入、版本确认和官方发布步骤见[插件安装与发布](../plugins.md)。

本教程涉及的参考实现保存在 [示例插件](../../examples/my-agent/index.ts)、[SDK 类型声明](../../packages/sdk/index.ts) 和 [测试工具](../../packages/testing/index.ts) 中。仓库的本地构建与安装流程可以独立验证，公共仓库是否已有对应版本仍需以实际发布情况为准。
