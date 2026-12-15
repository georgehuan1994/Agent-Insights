# Agent Insights 公共依赖与工程架构设计

[项目首页](../README.md) · [产品定位](project.md) · [Stage 3 证据模型](stage-3/model.md) · [内置来源研究](stage-3/plugins.md)

**第一阶段已完成。** 设计基线为 `main` 的 `1d0d645`。第 1 节反映提取公共基础能力后的依赖关系。目录与回放的判别联合、Codex 回放组装归位和重复逻辑收敛仍是后续迁移目标。HTTP 协议和命令行入口保持兼容。

**`IBranch` 和 `ISessionInfo` 由三种产品共用。** 它们声明在 [Codex 目录](../src/codex/catalog.ts#L9)，[Claude Code](../src/claude/catalog.ts) 和 [UED](../src/ued/catalog.ts#L295) 通过 `ISessionInfo.branches` 使用同一份分支定义。Codex 和 Claude Code 把文件路径写入 `path`，UED 则把 `claude~demo01` 这样的目录键同时写入 `id` 与 `path`。迁移后，类型系统将区分文件分支和宿主分支，浏览器仍只按分支 ID 选择。

## 1. 当前依赖与问题

下图按 TypeScript AST 中的静态 `import` 聚合，箭头从使用方指向声明或实现所在的目录。核查范围为 `src/` 下 33 个业务 TypeScript 文件和 2 个 Worker 入口，排除 19 个测试文件与 2 个 `fixture.ts`。目录内引用、第三方包和 Node 内置模块省略。

```mermaid
flowchart LR
    web -->|目录与加载| codex
    web -->|目录与加载| claude
    web -->|宿主索引与关联| ued
    web -->|界面与回放| replay
    web -->|路由与读取| shared
    ued -->|原生核验与目录类型| codex
    ued -->|原生核验| claude
    ued -->|回放模型与 Codex 组装| replay
    ued -->|路由、遮盖与读取| shared
    claude -->|仅目录类型| codex
    claude -->|仅回放类型| replay
    claude -->|读取与遮盖| shared
    codex -->|读取| shared
    replay -->|离线入口与回放组装| codex
    replay -->|路由与遮盖| shared
```

这 15 条跨目录依赖中有 13 条包含运行时导入。[Claude 目录](../src/claude/catalog.ts)引用 Codex 的目录类型，[Claude 回放](../src/claude/replay.ts)引用回放模型，两处依赖都只用于类型检查。[Claude 来源读取](../src/claude/source.ts)在运行时直接使用公共层的 `ReadFailure` 和 `sourceStamp`。公共层没有指向产品或界面的依赖。

| 现状 | 维护成本 | 设计决策 |
| --- | --- | --- |
| [Codex 目录](../src/codex/catalog.ts) 同时声明三方共用模型并读取 SQLite | 改一个公共字段需要进入产品实现查找使用范围 | 迁出目录契约，按来源区分分支 |
| [回放模型](../src/replay/model.ts) 同时定义五个接口并调用 Codex 的轮次和关系算法 | 导入组装函数就会进入 Codex 依赖链 | 拆开纯数据和产品组装 |
| [UED 跳转](../src/ued/observations.ts#L80) 已改用公共路由 | 迁移前宿主为生成链接需导入 Web 界面配置，两个目录互相依赖 | 第一阶段已移除 UED 对 Web 的引用，界面文案留在 [Web 产品表](../src/web/providers.ts) |
| [缓存](../src/web/cache.ts)、[Worker](../src/web/worker.ts) 与 [HTTP](../src/web/protocol.ts) 各自描述加载结果 | 同名类型承载不同数据，同一数据又有多个名称 | 分清文件、线程消息与浏览器响应的边界 |
| [回放客户端](../src/replay/client.ts) 与 Worker 各解析一份定位表达式 | 修改一端可能导致选中的块与搜索结果不一致 | 共享定位语法，分开校验搜索词、链接和按行请求 |

两个 Worker 还各有一条显式启动链。[解析入口](../src/web/worker-entry.mjs) 通过 `tsImport` 加载 `web/worker.ts`，[窗口索引入口](../src/ued/indexer.mjs) 加载 `ued/catalog.ts` 中的 `indexWindow`。这两条路径都在各自目录内。检查依赖时还要单独检查 `new Worker` 的 URL 和打包入口。

## 2. 目标结构与依赖方向

```text
src/
├── shared/
│   ├── catalog.ts       会话目录模型与通用排序
│   ├── replay.ts        回放数据模型
│   ├── provider.ts      产品标识、角色与路由
│   ├── locator.ts       来源、行号与内容块定位
│   ├── fields.ts        宽松的 JSON 字段读取
│   ├── privacy.ts       单行内容的公共遮盖规则
│   └── node/
│       ├── errors.ts    读取异常
│       └── source.ts    文件版本与元数据
├── codex/               Codex 原生解析与回放组装
├── claude/              Claude Code 原生解析与回放组装
├── ued/                 宿主观察与原生证据关联
├── replay/              回放界面与离线导出
└── web/                 HTTP 服务、缓存、Worker 与在线界面
```

| 使用方 | 允许依赖的工程模块 | 边界 |
| --- | --- | --- |
| `shared/` 顶层 | 同层纯数据与纯函数 | 禁止反向导入产品、Web、回放界面及 `shared/node`，不初始化 DOM 或访问本机资源 |
| `shared/node/` | 公共纯模块和同层 Node 能力 | 不依赖产品和界面，不自行决定某个路径能否读取 |
| `codex/`、`claude/` | 各自内部模块与公共模块 | 各自发现、校验、重建并生成 `TReplay`，两种原生解析互不依赖 |
| `ued/` | 公共模块和两种原生来源的读取、回放入口 | 允许 `ued/native.ts` 核验原生记录，宿主观察主动引用纯路由定义，解除对 Web 的依赖 |
| `replay/` | 界面使用公共纯模块，离线构建入口额外使用 Codex | `client.ts`、`stream.ts`、`view.ts` 可进浏览器包，`build.ts` 仅在 Node 运行 |
| `web/` | 服务端组合三种来源，浏览器使用公共纯模块、HTTP 类型与回放界面 | 客户端不得直接或间接加载文件系统、SQLite、Worker 实现或产品解析器 |

保留现有内置产品分流、两个 Worker 的生命周期和本地只读模式。`web/server.ts` 选择目录，`web/worker.ts` 选择解析路径。此次设计不引入插件加载器、通用基类、持久化事件库或新的运行时依赖。

### ESLint 依赖检查

[ESLint 配置](../eslint.config.js) 直接启用 `eslint-plugin-import` 的 `import/no-restricted-paths`，由 `eslint-import-resolver-typescript` 把 NodeNext 的 `.js` 导入解析到对应的 `.ts` 源文件。两者只用于开发检查。仓库不维护自定义 ESLint 规则。

`zones` 以 `src/` 为基准。`target` 指定使用方，`from` 指定受限来源，`except` 列出相对 `from` 的例外。例如 `{ target: "claude", from: ".", except: ["claude", "shared"] }` 将 Claude 的常规依赖限定在自身和公共层。新增子目录直接沿用父目录的限制。

| 约束 | 执行规则 |
| --- | --- |
| 公共层、产品与界面的方向 | `import/no-restricted-paths` 检查实际文件路径，覆盖目录、子目录、类型导入、再导出和字面量动态导入。`shared/node` 允许依赖公共纯模块，公共纯模块不能反向导入 |
| 特定模块的入口 | [入口清单](../eslint/imports.js) 中的 `entries` 记录产品、服务端及离线入口，`integration` 记录测试入口。目录例外只对指定的调用文件生效。ESLint 核心规则 `no-restricted-imports` 核对导出原名及类型限制，防止从同一文件夹带其他符号 |
| 浏览器与 Node 隔离 | Web 和回放目录中，服务端文件单独列出，其余业务文件默认按浏览器代码检查。`import/no-nodejs-modules` 拦截 Node 内置模块，`no-restricted-globals` 限制 Node 全局变量，Web 协议与产品配置也不能引用页面或服务 |
| 非标准加载入口 | TypeScript ESLint 的 `consistent-type-imports` 和 `no-require-imports` 要求显式导入类型和使用 ES 模块。核心规则 `no-restricted-syntax` 补充约束计算路径、受限入口的再导出、`tsImport` 和 `new Worker(new URL(...))` 的目标 |

**过渡期只放行已存在的引用。** `migration` 按调用文件、目标文件、原始符号和类型或值记录，每阶段随源码迁移删除。第一阶段已删除读取异常、文件版本、单行遮盖和产品路由的四组例外，仅保留第二、三阶段所需的引用。以 `IEvidence` 为例，当前仅 [旧版回放组装](../src/replay/model.ts) 可跨目录从 Codex 按类型引用它。迁回 Codex 后删除这项例外。`ISegment` 没有跨目录例外。两个产品各自声明同名接口不会报错。

**验证与升级。** 目录检查依赖成功的模块解析。`pnpm check` 同时运行 TypeScript 和 `import/no-unresolved`。[规则测试](../eslint/architecture.test.js) 在临时目录创建可解析的目标文件，核验六个分区的 36 种组合、混合导入和 Worker 入口，再用 TypeScript AST 检查失效的迁移项。

当前 `eslint-plugin-import@2.32.0` 的 ESLint 同伴依赖声明只到 9。[pnpm 配置](../pnpm-workspace.yaml) 只对已实测的 `2.32.0` 与 `eslint@10.17.0` 组合设置例外。升级时先检查插件声明，重新运行 `pnpm peers check`、`pnpm check` 和规则测试。上游支持项目版本后移除该例外。

## 3. 核心契约与分支选择

**同一契约的不同分支只要有字段差异，就使用判别联合。** 协议、产品或状态决定某个字段能否存在、是否必需、类型或含义时，将该字段移入对应分支。只把含义、单位和约束一致的字段放入公共部分。分支内部确实可能缺失的数据仍可选，如旧版 Codex 记录没有 `ordinal`。不要用一组可选字段表示互斥状态。

优先复用已有的 `provider`、`kind`、`type`、`action` 等字面量。现有字段无法可靠区分时，由知道来源的构造方加内部标记。消费端先收窄再访问专属字段，穷尽分支后用 `never` 校验遗漏。对外 JSON 只输出既有字段，读取旧数据时仅恢复有充分依据的判别信息。

### 三种标识各有用途

| 概念 | 合成示例 | 有效范围 |
| --- | --- | --- |
| 会话目录项 `TSessionInfo.id` | Claude 子代理 `123e4567-e89b-12d3-a456-426614174000~demo01`，UED 会话 `claude~demo01` | 当前产品内的目录和路由 |
| 分支 `TBranch.id` | Codex 物理 ID `123e4567-e89b-12d3-a456-426614174001` | 当前会话的可选分支，可能与逻辑线程 ID 不同 |
| 服务端会话缓存键 | `ued:claude~demo01` | 区分不同产品的同名会话，仍需核对分支和版本 |

快照另有服务端签发的随机 UUID。同一会话刷新后可以持有新的快照 ID。`A`、`S1`、`W1` 等来源短名只在各自快照内有效。

### 目录的产品与条目必须一致

| 目标联合 | 判别依据 | 字段约束 |
| --- | --- | --- |
| `TCatalog` | `provider` | 三个分支的 `items` 分别只含本产品条目。Codex 有 `degraded: boolean`，Claude 和 UED 固定为 `false` |
| `TSessionInfo` 的 Codex 分支 | `provider: "codex"` | 文件候选为 `IFileBranch[]`，允许零到多个。无候选时无首选，有多个时首选也可能缺失。`child: true` 可能只有来源标记、没有 `parent`，归档状态与是否子线程独立 |
| Claude 分支 | `provider: "claude"`，再按 `child` 和候选状态区分 | 主会话无 `parent`，子代理必有 `parent`。两者均未归档。正常时有一个文件分支和首选 ID，冲突时为 `branches: []` 且没有首选 |
| UED 分支 | `provider: "ued"`，再按 `session`、`window`、`changes` 区分 | 恰有一个宿主分支 `[IHostBranch]`，首选 ID 等于目录键，无父线程和归档。窗口用 `run` 表示启动时间，普通会话使用工作目录，仅文件追踪的入口不需要工作目录 |
| `TDirectory`、`TSessionRow` | 按请求路由确定产品，按各分支投影 | 仅 Codex 的目录响应可能带 `current`。窗口在 HTTP 边界将 `run` 投影回 `cwd`，并保留 `child: true` 的列表分组行为。浏览器只接收分支 ID 数组 |

`ISessionInfo` 与 `ICatalog` 是当前声明名。迁移后不在共用基类上写 `branches: TBranch[]`，以免同一行同时出现文件和宿主候选。对外目录逐字段构造，不直接展开内部对象。对联合整体做 `Omit` 会丢掉分支专属字段，应按分支映射。

### 用判别联合约束定位值

在 `shared/catalog.ts` 中用 `TBranch` 取代旧 `IBranch`。有 `preferred` 时，它必须指向一个候选分支的 `id`。宿主分支复用 `id`，无需额外维护与它相等的 `path` 或 `key`。

```typescript
/** 可通过本机文件打开的原生会话分支 */
export interface IFileBranch {
	/** 分支来源类别 */
	kind: "file";

	/** 文件分支标识，Codex 物理 ID 如 `123e4567-e89b-12d3-a456-426614174001` */
	id: string;

	/** 经目录核验的本机文件绝对路径 */
	path: string;
}

/** 通过宿主目录键打开的会话或窗口 */
export interface IHostBranch {
	/** 分支来源类别 */
	kind: "host";

	/** 宿主目录键，会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3` */
	id: string;
}

/** 会话目录中可单独打开的分支 */
export type TBranch = IFileBranch | IHostBranch;
```

在 [`selectPath`](../src/web/server.ts#L66) 中完成目录校验后，返回携带来源的选择结果。下面的示例展示传给缓存的最小数据。原生会话的 `id` 与分支物理 ID 分开保存，宿主直接复用已核准的目录键。

```typescript
/** 原生会话后端 */
type TBackend = "codex" | "claude";

/** 已核准的加载目标 */
type TSelectedTarget = {
	/** 文件所属的原生产品 */
	provider: TBackend;

	/** 目录中的逻辑线程或 Claude 会话标识 */
	id: string;

	/** 已匹配的文件分支 */
	branch: IFileBranch;
} | {
	/** 目标所属的宿主产品 */
	provider: "ued";

	/** 已匹配的宿主目录项 */
	branch: IHostBranch;
};

/**
 * 生成产品隔离的服务端会话缓存键
 * @param target 通过目录校验的加载目标
 * @returns 保持原有前缀的会话键，如 `ued:claude~demo01`
 */
function cacheKey(target: TSelectedTarget): string {
	switch (target.provider) {
		case "codex": return target.id;
		case "claude": return "claude:" + target.id;
		case "ued": return "ued:" + target.branch.id;
	}
}
```

`TBranch` 供纯分支逻辑使用，`kind === "file"` 时才能访问 `path`。缓存与 Worker 之间继续保留产品判别。用缓存键查找快照时仍须同时校验分支定位值、宿主范围和版本，不能用会话键替代分支。

| 构造或消费位置 | 迁移要求 |
| --- | --- |
| [Codex 目录](../src/codex/catalog.ts#L294) | 局部候选与 `preferredBranch` 参数使用 `IFileBranch[]`。排除物理 ID 冲突，单候选默认选中。多候选只比较状态库 `rollout_path` 与已枚举文件的规范化文件名，忽略目录、大小写和 `.zst` 后缀 |
| [Claude 目录](../src/claude/catalog.ts#L158) | 主会话和子代理均生成 `file` 分支。组合 ID 中的 `~` 不能用来推断来源。重复 ID 保留目录项，清空候选和首选值 |
| [UED 目录](../src/ued/catalog.ts#L295) | 后端会话、`window~…` 窗口及 `changes~…` 文件追踪入口均生成 `host` 分支，`preferred` 沿用目录键 |
| [服务端目录投影](../src/web/server.ts#L27) | `publicRow` 只投影分支 ID，浏览器仍接收 `TSessionRow.branches: string[]`。分支的 `kind` 和文件路径留在服务端目录中 |
| [缓存加载](../src/web/cache.ts#L258) | 将内部调用改为 `ReplayCache.load(target, signal)`，由缓存推导会话键并在收窄后比较 `branch.path` 或 `branch.id`，避免两个无约束的字符串错配。同步更新直接调用缓存的测试 |

HTTP 选择顺序保持不变。空候选直接返回 `404 not-found`。有候选时按 `branch ?? preferred` 选择，未能确定或显式传空串时返回 `409 choose-branch`，指定未知 ID 返回 `404 not-found`。浏览器打开链接时先按 `physical || item?.preferred` 处理空串。对仍在索引、尚未列出的宿主后端会话，浏览器还可用自身 ID 请求核验。不能将两个入口的回退规则合并。任何客户端传入的路径都不能直接用于读取文件。

### 在线、离线与线程消息

| 所在位置 | 数据形态 | 归属决策 |
| --- | --- | --- |
| [Codex 文件读取](../src/codex/rollout.ts#L334) | `ISnapshot` 包含 `file: IRollout` 与 `raw: Buffer` | 原文字节与行元数据由 Codex 持有 |
| [解析线程](../src/web/worker.ts#L12) | `ILoaded` 包含 `replay`、`stamps: Map<string, string>` 和可选的 `children` | 改为 `TWorkerLoaded`。`TQuery`、`IRequest` 及取代 `IReply` 的 `TReply` 留在线程边界，缓存只按类型导入 |
| [服务端缓存](../src/web/cache.ts#L12) | `ISnapshot` 只包含 `snapshot` 与 `replay` | 删除这份同形私有声明，缓存保留内部回放，序列化时投影为 HTTP 的 `ILoaded`。`ISlot` 及其状态联合与等待任务留在缓存内部 |
| [HTTP 协议](../src/web/protocol.ts) | `IDirectory`、`TSessionRow`、`ILoaded`、`ISearchResult`、`IChangeResult` | 保留既有 JSON 字段。目录隐藏分支路径，详情中的 `IOrigin.path` 仍供来源展示和编辑器跳转 |
| [回放客户端](../src/replay/client.ts#L22) | `IReplayReader` 组合 `TReadRecord` 和搜索方法 | 在线由 `remote` 绑定快照，离线直接使用内嵌的可展示记录，不创建读取服务 |

### 回放中的五个判别联合

`IReplay.files` 列出本次采用的来源，客户端按 `IOrigin.label` 建立索引。沿 `IReplay.rounds`、`IRound.entries`、`IEntry.lines` 取得记录后，使用 `line.source ?? round.source` 确定来源。迁移时在各自的构造点区分以下形态。

| 当前声明 → 目标联合 | 判别字段 | 分支独有的约束 |
| --- | --- | --- |
| `IReplay` → `TReplay` | `provider` | Codex 的在线和离线数据均可能省略产品标识，读取时在内部补为 `codex`。[Claude](../src/claude/replay.ts) 必有 `standaloneAgent: boolean`。UED 固定 `version: "ACP"`。只有 Claude 分支携带 `standaloneAgent` |
| `IRound` → `TRound` | `role` | `native` 是原生轮次。仅 `host` 包含必填的分组标题和 `kind`，包括 `session`、`load`、`resume`、`prompt`、`files`、`window`。普通窗口日志也可以生成多个请求分组 |
| `IEntry` → `TEntry` | `origin` | 原生事件可带 `peer`、`time`，窗口观察可带 `clock`，历史索引可带 `time`，文件批次和空窗口缺口可没有时间。保留事件分类 `kind`，身份冲突可将其改为 `ued_gap`，因此用独立标记区分字段。双向链接和说明可出现在各分支 |
| `IOrigin` → `TOrigin` | `role` | 区分原生主链、附属子代理、单独打开的子代理、窗口日志、结构化文件及宿主附加的原生证据。仅附属子代理需要 `agent`。独立子代理的 `thread` 是代理 ID，窗口和结构化文件应分别保存窗口键、目录键或外层会话 ID，出站时再映射回 `thread` |
| `IRecordLine` → `TRecordLine` | `sourceKind` | Codex 物理行可有 `ordinal`，Claude 行可有从 0 开始的 `block`。ACP 窗口行保留物理行号和字节偏移。结构化记录使用来源内序号、`offset: 0` 和必填的 `location`。后两者都投影为 `projected: true` |

一个条目可以同时引用窗口行、原生块和文件批次。[双向关联测试](../src/ued/server.test.ts) 覆盖了这种组合。`TReplay.provider` 决定回放的主视角，每一条引用仍保留自己的判别值。`addSource` 按路径复用来源，重新分配的短名不能用来反推来源类别。

**兼容现有 JSON。** 将构造阶段的类型和对外展示类型分开。HTTP 与离线导出在同一投影函数中去掉新增的内部标记，保留原有的 `provider` 缺省行为。浏览器只对实际可见的字段作判别，如 `projected` 与 `location`。没有 `ordinal` 和 `block` 的旧物理行只能显示为普通行，不能猜测来源。按行查询去掉块下标，条目上的块下标仍保留。

### 加载请求、回复与缓存状态

| 位置 | 目标联合 | 必需字段与限制 |
| --- | --- | --- |
| [解析请求](../src/web/worker.ts) | `TQuery` 先按 `action`，再对 `load` 按 `provider` 收窄 | `record` 只需文件短名和行号，`search` 只需检索词。加载 Codex 必有会话路径和原生会话根目录，Claude 必有会话路径和 `claudeHome`。两者可附带 `sources`。UED 必有目录键、`sources` 和 Codex 会话根目录，可选 `claudeHome`，无文件路径 |
| 加载成功 | `TWorkerLoaded` 按产品和 Claude 主会话、独立子代理区分 | 各分支持有对应的回放和版本表。仅 Claude 主会话要求 `children: string`，空字符串表示无法确认目录版本，不能当作字段不存在 |
| [线程回复](../src/web/cache.ts) | `TReply<T>` 按 `ok` 区分成功与失败 | 成功必有对应命令的结果，失败必有错误码。由 `query.action` 推导结果类型，去掉调用方手写的 `ask<T>` 返回值断言 |
| 缓存项 | `ISlot` 组合 `TSelectedTarget` 与 `TSlotState` | `loading` 有共享加载任务，`ready` 持有回放和版本表，`failed` 保留失败原因。已成功的线程仍可失败，关闭或淘汰时移出缓存并终止线程 |

```typescript
/** 解析线程对单次命令的回复 */
type TReply<T> = {
	/** 命令成功 */
	ok: true;

	/** 与命令匹配的结果 */
	value: T;

	/** 成功时不能携带错误码 */
	error?: never;
} | {
	/** 命令失败 */
	ok: false;

	/** 可传递的错误码，如 `expired` */
	error: string;

	/** 失败时不能携带查询结果 */
	value?: never;
};
```

`ReadFailure` 在同一个 JavaScript 运行环境中只有一个类定义。Worker 将内部异常转换为约定错误码，主线程根据错误码创建异常。跨线程传递的数据不依赖对象原型或 `instanceof`。

### 产品内部跨文件传递的联合

- **Codex**　在 [记录解析](../src/codex/rollout.ts) 中将本产品的 `IEvidence` 细分为 `TEvidence`。按记录类别和已识别的事件类型收窄，调用引用、轮次耗时、命令退出码和子代理标识分别归入对应分支。保留未知记录，未识别的完成事件或用量记录仍可能带有用于核验历史边界的线程 ID。历史片段 `ISegment` 始终由文件和前缀长度组成，保持本产品内的接口。
- **Claude Code**　[文件枚举与读取](../src/claude/source.ts) 中的 `IClaudeFile` 改为 `TClaudeFile`，主文件无 `agentId`，子文件必有。`IClaudeSource` 改为 `TClaudeSource`，区分主会话、独立打开的子代理和随主会话附带的子代理。后者必有代理显示名和已验证的派发元数据。独立打开时允许没有元数据，存在时 `toolUseId`、`metaPath`、`metaStamp` 必须成组出现。
- **UED**　窗口索引、协议配对、证据匹配和文件变更分别由各自的状态决定字段。

| 当前声明 → 目标联合 | 区分方式 | 必须保留的行为 |
| --- | --- | --- |
| [`IWindowLog`](../src/ued/catalog.ts) → `TWindowLog` | 索引状态为待处理、就绪或读取失败 | 待处理没有 `sessions`，就绪可为空数组。失败需保留不可读状态，不能等同于已成功索引的空窗口 |
| [`IFrame`](../src/ued/protocol.ts) → `TFrame` | 用 `type` 区分请求、响应、通知和缺口 | 请求和响应必须有编号，通知允许缺少编号。请求和通知携带 `params`，响应为 `result` 或 `error`。缺口带 `gap`，无有效正文，不参与配对 |
| [`IObservation`](../src/ued/observations.ts) → `TObservation` | 按 `kind` 区分工具、消息、权限和文件变更 | 窗口记录需要 `scope` 与 `history`。变更记录需要 `path` 和 `fileEntry`。工具可关联其他来源，消息增量也可能携带补丁或路径 |
| [`INativeMatch`](../src/ued/native.ts) → `TNativeMatch` | 按 `backend` 和 `kind` 区分 | Claude 工具可带名称、路径和唯一匹配的补丁。Codex 工具、消息与文件变更各自匹配，文件变更可涉及多条路径。权限关联工具，不能按两个 `kind` 相等作通用判断 |
| [`IChangeFile`](../src/ued/changes.ts) → `TChangeFile` | 先区分索引可用性，再按 `schemaVersion` 收窄 | 索引不可用时保留告警和 `fileIndex: -1`。版本 2 支持独立基线与批次分片，版本 3 内嵌批次。有效索引内的单个文件仍可能有告警 |

同一分支中可独立缺省的元数据保留原义，如 `IHistoryRow.transcript`。字段组合完全一致的结果（如 `ISearchResult`、`IChangeResult`）继续使用各自的接口。

## 4. 声明、函数与类的归属

按第 1 节的扫描范围，现有业务模块导出 33 个接口、5 个类型别名、61 个函数、3 个类和 5 个常量。第 3 节按使用场景区分加载结果，这里按迁移目的地列出归属，并标出与导出项密切相关的内部声明。

### 迁入公共模块的内容

| 目标文件 | 现有来源与拟保留的能力 | 应保持的语义 |
| --- | --- | --- |
| `shared/catalog.ts` | [Codex](../src/codex/catalog.ts) 的 `IBranch`、`ISessionInfo`、`ICatalog`，以及 Codex 和 [Claude](../src/claude/catalog.ts) 的 `byActivity` | 分别迁为 `TBranch`、`TSessionInfo`、`TCatalog`。两种原生目录按时间降序，同时间按 ID 升序排列。UED 仍仅按时间降序，同时间保留插入顺序 |
| `shared/replay.ts` | [回放模型](../src/replay/model.ts) 的 `IRecordLine`、`IEntry`、`IRound`、`IOrigin`、`IReplay` | 对应 `TRecordLine`、`TEntry`、`TRound`、`TOrigin`、`TReplay`。只声明数据，公共投影函数与类型分开存放，保持线上和离线字段兼容 |
| `shared/provider.ts` | [公共路由](../src/shared/provider.ts) 的 `TBackend`、`TProvider`、`IProviderRoute`、`providerRoutes`、`matchProvider`、`providerFor` 和 `isRouteId` | `TBackend` 仅含 `codex` 和 `claude`，通过 `type TProvider = TBackend \| "ued"` 扩展为全部产品。`IReplay.provider` 和 `IFrame.backend` 各自引用对应类型。Web 的 `providers` 组合公共路径、角色与本地的名称、空状态文案 |
| `shared/locator.ts` | [客户端匹配](../src/replay/client.ts)、[链接检查](../src/replay/view.ts#L322) 和 [Worker 搜索](../src/web/worker.ts#L170) 的定位规则 | 提供 `parseSearchLocator`、`parseLinkLocator` 与位置匹配函数。搜索可省略来源，链接必须指定来源。行号从 1 开始，块下标可省略且从 0 开始。解析失败返回 `undefined`，调用方按入口决定后续处理 |
| `shared/fields.ts` | [Claude 事件](../src/claude/events.ts) 的 `fields`、[Codex 关联](../src/codex/relations.ts) 的 `object`、UED 的 `protocol`、`native`、`observations` 中的 `fields` 和 [变更读取](../src/ued/changes.ts) 的 `row` | 六处统一为 `fields(value: unknown): TFields`。`TFields` 表示 `Record<string, unknown>`。除数组和 `null` 外的对象均返回原引用，其余输入每次返回新的空对象 |
| `shared/privacy.ts` | [单行遮盖](../src/shared/privacy.ts) 的 `protectLine`、`IProtectedLine` 和内部过滤规则 | 未触发遮盖时原样保留文本，触发时保留块位置和 `masked`。保留现有压缩记录保护，避免迁移时减少任何调用方的遮盖范围 |
| `shared/node/errors.ts` | [`ReadFailure`](../src/shared/node/errors.ts#L2) | 保留错误码和物理行号，未定位时行号为 0。同步迁移所有构造点和捕获点 |
| `shared/node/source.ts` | [`sourceStamp`](../src/shared/node/source.ts#L9) | 保留 `dev:ino:size:mtimeNs:ctimeNs` 的顺序和纳秒精度，无法确认普通文件时返回空字符串。Claude 的目录摘要 `childStamp` 仍由 Claude 生成 |

`shared/provider.ts` 只维护一份产品到路径和角色的映射。路由按 `TProvider` 索引，原生核验只接受 `TBackend`。浏览器导航使用 `providerFor`，未匹配时回到 Codex 以兼容旧链接。服务端和回放链接使用 `matchProvider`，只接受已注册的路径前缀。`isRouteId` 校验单个标识的字符范围，目录负责核验归属。UED 的 `jump` 直接使用公共路径构造链接。`IProviderInfo` 中的界面配置留在 Web。新增宿主产品时，不能自动扩大 ACP 原生后端的取值范围。

`protectLine` 当前根据记录内容识别压缩上下文，调用方无需传入产品标识。迁移时保留对 `compacted`、`compact_boundary` 与 `isCompactSummary` 的统一保护，不按当前产品缩小范围。依赖产品语义的附加处理留在原处，包括各产品的标题筛选、[ACP 正文过滤](../src/ued/protocol.ts) 和 [UED 补丁遮盖](../src/ued/changes.ts)。

### 留在业务模块的内容

| 所有者 | 主要声明、函数或类 | 职责和变更 |
| --- | --- | --- |
| Codex 来源 | `readCatalog`、`rolloutFilename`、`IRollout`、`ISourceFile`、`readSnapshot`、`scanRollouts`、`findRollout`、`loadSession`、`iterateLocalSession` | 逻辑线程与物理文件的映射、压缩读取、历史前缀和直属子代理验证 |
| Codex 重建 | `ISegment`、`history`、`localStart`、`isCall`、`reconstruct`、`IRelation`、`relate` | 保留继承边界、同轮配对、重复与冲突规则 |
| Codex 回放 | [`buildReplay`](../src/replay/model.ts#L284) 及私有 `lineOf`、`content`、`preview`、`entriesFor` | 整体迁至 `codex/replay.ts`，更新离线入口、Web 服务的解析线程、UED 原生读取及 Codex 回放测试。迁完移除原 `replay/model.ts`，更新旧文档引用 |
| Claude Code | `IClaudeFile`、`IClaudeSource`、`readClaudeCatalog`、`scanClaude`、`agentMeta`、`childStamp`、`loadClaudeSession`、`reconstructClaude`、`buildClaudeReplay` | 保留会话身份、子代理派发与回执、按输入分组和内容块配对 |
| UED 目录 | [`HostDirectory`](../src/ued/catalog.ts#L301)、`IHistoryRow`、`IWindowLog`、`IHostSources`、`validId`、`windowFrames`、`indexWindow` | `catalog` 提供渐进目录，`ready` 等待索引，`sources` 确定关联范围，`close` 停止索引线程 |
| UED 观察与关联 | `IFrame`、`parseProtocol`、`IObservation`、`addSource`、`jump`、`appendWindow`、`INativeMatch`、`readNative`、`nativeIndex`、`buildHostReplay`、`observeNative` | 保留连接方向、请求区间、SDK 映射、原生证据匹配和双向投影 |
| UED 文件变更 | `IChangeIndex`、`IChangeFile`、`IChangeBatch`、`listChanges`、`readChanges`、`coverage` | 保留分片代次、路径核对、补丁遮盖与唯一覆盖范围判定 |
| [回放客户端](../src/replay/client.ts) | `mount`、`resetReplay`、`IReplayReader` | 协调筛选、条目选择和阅读位置恢复，按需向在线服务取行 |
| [时间线](../src/replay/stream.ts) | `groups`、`hostGroups`、`group`、`hostGroup`、`linkedHost`、`tile` | 按原生执行或宿主观察分组，渲染条目和关联标记 |
| [回放视图](../src/replay/view.ts) | `get`、`el`、`icon`、`setupIcons`、`clock`、`duration` | 封装模板元素、图标和本地时间显示，在线界面可直接复用 |
| [来源面板](../src/replay/view.ts#L180) | `TReadRecord`、`clearRecord`、`restoreRecord`、`inspect`、`setupCode` | 管理按行读取、取消和恢复，以及原文的显示与复制 |
| [离线构建](../src/replay/build.ts) | `renderPage` | 在 Node 中将脚本、样式和已转义的回放数据嵌入单个 HTML |
| Web 应用 | `createApp`、`assets`、`ReplayCache`、`setupLibrary`、`switchLibrary`、`updateDirectory`、`mark` | 主线程处理路由、缓存和任务生命周期，解析线程持有可查询正文，浏览器管理导航和目录状态 |

`ReplayCache` 与 `HostDirectory` 分别拥有可释放的线程和跨请求状态，保留独立的类。`createApp` 始终创建 `ReplayCache`，仅在配置 `uedHome` 时创建 `HostDirectory` 并传给缓存。服务关闭时由 `ReplayCache.close()` 关闭已启用的目录并释放快照。新功能只有在需要持有状态、约束操作顺序或管理资源时才优先考虑类。解析、转换和比较使用具名函数。

### 同名实现的取舍

同名声明限于各自模块，跨模块契约由明确的公共入口导出。`IEvidence`、`ISegment` 等名称相同、没有共同业务契约的声明各自独立。若两个产品需要交换信息，先定义能准确表达双方语义的公共模型，避免通过别名或再导出引入对方的内部类型。

| 名称 | 保留差异或限定复用范围的理由 |
| --- | --- |
| `IEvidence`、`ISegment` | Codex 分别表示单条物理记录与文件历史片段。Claude 的 `IEvidence` 是整份文件的关联索引，UED 的 `ISegment` 持有活动请求集合与 SDK 初始化帧。同名类型留在各自产品。现有 `replay/model.ts` 对 Codex `IEvidence` 的临时依赖在第 3 阶段消除 |
| `TRow`、`object` | Codex 的 SQLite 行使用 `SQLOutputValue`，保留其类型。UED 变更行可用 `TFields`。Codex `rollout.object` 对非法输入抛出 `ReadFailure("shape")`，不能换成宽松字段读取 |
| `caption`、`text` | Codex 与 Claude 的标题过滤规则不同。UED 先检查遮盖，再限制为 300 个码元，历史标题另截到 100。Claude 的 `text` 不截断。[UED 观察](../src/ued/observations.ts#L102) 单次提取最多 8192 个 UTF-16 码元，连续消息分块合并后最多保留 64000 个 |
| `decode`、`read`、`unique`、`children` | Codex 验证文件首行和序号，Claude 逐行核对会话与代理身份，UED 将损坏的协议行保留为缺口。Codex 找不到文件时抛错，UED 可保留缺少原生证据的观察。文件枚举、前缀读取和子代理遍历分别保留 |
| `identifier`、`validId` | UED 协议与原生匹配中的 `identifier` 可在 UED 内部共用。单个会话 ID、组合目录键与协议对象 ID 允许的字符和长度不同 |
| `collect`、`connect`、`content`、`preview`、`payload`、`project`、`record`、`row` | 目录采样、记录解码、条目组装、证据关联的输入和副作用不同。只抽出已验证等价的字段读取，其他函数保留在调用方附近 |
| `label`、`jump`、`search`、`drag`、`observe` | 文件编号与文本校验、界面跳转与链接生成、输入防抖与记录匹配、不同面板的拖动、版本采集与页面轮询各有独立语义 |

### 新增声明和模块的判断顺序

1. **确定归属。** 先放在负责校验输入、决定失败行为的模块。仅一个调用方的类型跟随调用方，整份文件内部使用的函数保持私有。
2. **核对复用条件。** 跨模块契约或多个实现的输入范围、返回值、错误、顺序和资源所有权都一致时，提取到对应的业务文件。例如 `byActivity` 可供两个原生目录共用，UED 的同时间排序仍归宿主决定。
3. **判断是否新增文件。** 现有文件能承担同一职责时直接复用。需要隔离运行环境、解除反向依赖，或出现可独立测试的新职责时再拆分。例如把 `sourceStamp` 放到 `shared/node`，让读取文件元数据的依赖止于服务端。避免将无关能力集中到 `utils.ts` 或 `types.ts`。
4. **命名与导出。** 接口用 `I` 前缀，类型别名用 `T` 前缀，类用职责名，函数名体现操作。仅导出实际跨文件使用的符号，纯类型通过 `import type` 引用，沿用 NodeNext 的 `.js` 导入路径及[源码注释规范](../AGENTS.md)。

## 5. 从目录到一条来源记录

以下追踪当前实现。第 3 节的新类型用于保留这些行为，新增判别字段只在内部传递。

### 发现会话与加载回放

1. **发现目录。** [导航](../src/web/app.ts#L312) 将哈希路由映射到当前产品。三条目录路径为 `/sessions`、`/claude/sessions`、`/ued/sessions`，在浏览器前加 `#`，请求 API 时前加 `/api`。[服务端](../src/web/server.ts#L85) 分别调用 `readCatalog`、`readClaudeCatalog` 或 `HostDirectory.catalog()`。UED 先返回已有条目，后台按窗口补索引。仅在日志中出现的会话允许等待 `ready()`，详情成功后再取目录。
2. **选择分支。** 服务端只在已枚举目录中选取候选。以 `#/ued/sessions/claude~demo01` 为例，选中的目录键为 `claude~demo01`，传入缓存的会话键为 `ued:claude~demo01`。Codex 使用裸线程 ID，Claude Code 加 `claude:` 前缀。Claude 子代理仅在查找宿主范围时归入主会话。
3. **取得快照。** `ReplayCache` 在启用 UED 时等待宿主索引，按会话键、定位值、序列化后的宿主范围及来源版本复用已有快照或共享加载任务。`load` 命令把产品与去掉缓存前缀的 ID 分开交给 [Worker](../src/web/worker.ts#L93)。加载中的任务尚无版本表，成功后才登记来源版本。
4. **重建时间线。** Codex 依次读取已核验的主链和直属子代理，Claude 按文件及内容块重建，UED 投影历史、窗口和文件批次。UED 用 `query.id` 打开宿主目录键，原生产品用 `query.path` 打开核验后的文件。先完成跨来源关联，再清空要传回主线程的 `raw`。每个解析 Worker 只持有一份可查询快照。

### 双向关联的证据边界

- **宿主查原生。** [`buildHostReplay`](../src/ued/replay.ts#L316) 先构建独立观察。窗口和仅文件追踪的入口可直接返回。后端会话先核验所选 ID，再查 SDK 映射的候选，一次最多四个。[`readNative`](../src/ued/native.ts#L68) 只打开可信目录中唯一命中的来源，历史中的 `transcriptPath` 仅用于核对文件名。Codex 在目标末端停止读取，并核对首行身份。
- **原生查宿主。** [`observeNative`](../src/ued/replay.ts#L362) 复用已构建的原生回放。以连接、外层会话、请求区间和 SDK 初始化行限定观察范围，再按后端、会话、证据类别与对象 ID 查唯一候选。按需复核工具名、路径或消息全文。历史加载、权限回复和文件监听保留各自含义，不能覆盖原生执行状态。
- **冲突与缺口。** 多候选不自动配对。原生文件缺失或身份冲突时，宿主仍可展示自己的证据与缺口。UED 的 ACP 二次过滤和补丁整段遮盖继续在宿主侧执行，不能从被遮盖的补丁推断完整匹配。
- **版本变化。** 读取窗口日志或核验原生来源时，传到 UED 的 `ReadFailure("changed")` 会中止当前快照。[变更索引与批次分片](../src/ued/changes.ts#L524) 读取失败可转为告警。[Claude 主会话](../src/claude/source.ts#L328) 关联附属子文件时可跳过抛出 `ReadFailure` 的子文件，独立打开该文件时则向上传递错误。

### 按快照查询与刷新

[`remote`](../src/web/app.ts#L131) 把请求绑定到已加载的会话和 `snapshot`。缓存同时校验会话键与快照 ID。用 Claude 第 12 行第二个内容块为例，`A:12[1]` 是检索表达式，`A-12-1` 是时间线条目键，`A:12` 是整行正文索引。搜索结果可以是 `{"A-12-1":12}`。同一行的块共用已遮盖正文，各条目单独保留块下标。

| 入口 | 接受的定位值 | 不能丢失的区别 |
| --- | --- | --- |
| 搜索 | `L12`、`A:12[1]`、`W1：L12` | 支持可选来源、全角冒号与块下标。未识别的表达式按普通词检索。HTTP 去除首尾空白后要求长度为 1 至 1024 |
| 会话链接 | `?at=A:12[1]` | 必须有来源、半角冒号和不以零开头的正行号。应用内链接仅允许 `branch`、`at`。首次在线挂载另限定位值最多 64 个码元 |
| 按行读取 | `/records/A/12` 加快照参数 | 来源名由大写字母及可选数字后缀组成，行号为不以零开头的正安全整数。仅允许快照已引用的记录，块下标由界面恢复 |
| 结构化记录 | `data.files[2].batches[0]` | `location` 保存原数组位置，`line` 表示该来源在快照内的序号。禁止把字段位置解释成磁盘行号 |

- **复用与失效。** 三个产品共用最多三份加载任务或快照，按最近使用顺序淘汰。取消一个等待者不影响其他请求。`changes` 核对文件版本、适用的 Claude 子目录摘要和宿主范围。检测到变化先提示，用户刷新成功后替换同分支的旧快照。已失效的令牌返回 `410 expired`。
- **在线与离线。** 在线搜索可匹配标题、正文与授权记录，并复核同一行中选定的工具块。离线搜索使用标题和内嵌原文。`pnpm codex:replay` 仍支持显式指定目录外的末端文件，父级与子代理从本机目录查找。离线页内嵌经过保护的数据并转义脚本内容，Web 继续使用独立脚本和样式。

## 6. 分阶段迁移与验收

第一阶段已完成，下一步是共享数据模型。每阶段连同直接导入方、测试和相关 ESLint 放行项一起迁移，独立提交。出现回归时先回退该阶段，保留前一阶段可运行的状态。

| 顺序 | 修改范围 | 通过条件 |
| --- | --- | --- |
| 1. 公共基础能力（已完成） | 迁移 `ReadFailure`、`sourceStamp`、`protectLine`。将产品标识、角色及路由移入公共模块，Web 保留界面配置 | 单个运行环境内异常类唯一。文件缺失、压缩记录、遮盖行为和旧链接回归通过，UED 不再导入 Web |
| 2. 共享数据模型 | 按第 3 节逐组迁移目录、回放、加载与关联判别联合，先调整构造方，再调整消费方与 HTTP、离线投影。同步 [Claude 目录断言](../src/claude/catalog.test.ts#L83) 与 [AGENTS 示例](../AGENTS.md) | 宿主不能取文件路径，目录不能混装来源，错误回复不能带结果。HTTP 和离线 JSON 与已有样本一致。`replay/model.ts` 暂留 Codex 组装 |
| 3. 产品实现归位 | 迁移 Codex 回放组装与调用方，移除空模块。仅向 `ued/native`、`web/worker` 和 `replay/build` 开放新的 `buildReplay` 入口，清空临时放行项。更新本文及 Stage 1、Stage 2、Stage 3 中涉及旧路径的链接 | 两种原生产品互不依赖，公共模块不导入具体产品。Web、UED 核验与离线导出各自的来源读取范围保持一致 |
| 4. 重复逻辑收敛 | 合并两处 `byActivity`、六处宽松字段读取及定位规则。UED 的协议标识校验只在产品内部复用 | 同时间排序、严格解析报错、搜索与深链语法差异、块级搜索及无结果状态都经测试覆盖 |

每阶段运行 `git diff --check`、`pnpm check`、`pnpm test` 和 `pnpm test:web`。[测试脚本](../package.json)已覆盖三种产品、公共层和 ESLint 规则，浏览器测试单独运行。第一阶段新增[文件版本](../src/shared/node/source.test.ts)、[单行遮盖](../src/shared/privacy.test.ts)和[产品路由](../src/shared/provider.test.ts)测试。

### 回归清单

- [ ] **类型与依赖**　用 TypeScript AST 区分值导入和类型导入，检查公共层无反向依赖，浏览器入口的传递依赖不含 Node 模块。验证文件分支能取路径、宿主分支直接取路径会触发类型错误。复查两个 `.mjs` 入口及源码链接。
- [ ] **判别联合**　用 `@ts-expect-error` 覆盖宿主传入文件分支、Claude 主会话缺少子目录摘要、错误回复携带结果和结构化行缺少 `location`。验证 Codex 产品标识缺省、Claude 块号为零、宿主附带原生来源、窗口索引为空和索引失败。检查内部标记不会出现在 HTTP 或离线 JSON 中。
- [ ] **目录与身份**　覆盖 [Codex 多分支与归档](../src/codex/catalog.test.ts)、[Claude 重复 ID](../src/claude/catalog.test.ts)、同 UUID 跨产品隔离、UED 渐进索引，以及 `branch` 缺失、空串、未知值和无候选的响应。
- [ ] **读取与保护**　覆盖 [Codex 前缀及解压](../src/codex/rollout.test.ts)、[Claude 子代理派发](../src/claude/source.test.ts)、[ACP 同号双向请求](../src/ued/protocol.test.ts)、[分片版本](../src/ued/changes.test.ts) 与 [补丁覆盖范围](../src/ued/coverage.test.ts)。非法输入、缺失、遮盖和空内容要能区分。
- [ ] **缓存与协议**　覆盖 [并发、取消与淘汰](../src/codex/cache.test.ts)、[本机 API 访问限制](../src/codex/server.test.ts)、[按块检索和迟到子代理](../src/claude/server.test.ts)、[UED 双向关联及身份冲突](../src/ued/server.test.ts)。目录不得暴露分支路径，查询不得越过当前快照。
- [ ] **阅读体验**　运行 [浏览器回归](../src/web/browser.test.ts) 验证切换、前进后退、刷新保留位置和关联跳转。用 [离线回放样本](../src/codex/replay.test.ts) 核对原文空白、中文偏移、脚本转义及脱网可读性。
