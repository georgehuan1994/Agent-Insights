# Agent Insights 公共依赖与工程架构设计

[项目首页](../README.md) · [产品定位](project.md) · [Stage 3 证据模型](stage-3/model.md) · [内置来源研究](stage-3/plugins.md)

**公共依赖的四个迁移阶段均已完成。** 三种产品共用[目录契约](../src/shared/catalog.ts)与[回放模型](../src/shared/replay.ts)。[展示投影](../src/shared/projection.ts)把内部回放转换成 HTTP 和离线页面沿用的 JSON。[Codex 回放组装](../src/codex/replay.ts)已移回产品目录。两个原生目录共用排序方法，六处宽松字段读取和在线、离线的定位规则也已合并。这里的阶段指第 6 节的重构顺序，与产品路线中的 Stage 1 至 Stage 3 分开计数。

**分支由来源决定。** Codex 和 Claude Code 的 `IFileBranch` 持有核准的本机文件路径。UED 的 `IHostBranch` 只持有目录键，如 `claude~demo01`。浏览器按分支 ID 请求加载，各产品在自己的目录中核对该 ID。想跟读一次请求，可以从[三种产品的请求流程](#三种产品的请求流程)开始。

## 1. 当前依赖与问题

下图按 TypeScript AST 中的静态 `import` 聚合，箭头从使用方指向声明或实现所在的目录。核查范围为 `src/` 下的业务 TypeScript 文件与 Worker 入口，排除测试和 `fixture.ts`。目录内引用、第三方包和 Node 内置模块省略。

```mermaid
flowchart LR
    server["web/server"] -->|目录、来源读取与回放| codex
    server -->|目录、回放与目录摘要| claude
    server -->|宿主索引与关联| ued
    server -->|路由、模型、投影、定位与读取| shared
    client["web/client"] -->|回放界面| replay
    client -->|路由与展示类型| shared
    client -.->|HTTP 类型| protocol["web/protocol.ts"]
    server -.->|HTTP 类型| protocol
    protocol -.->|产品与回放类型| shared
    ued -->|原生核验与回放| codex
    ued -->|原生核验| claude
    ued -->|路由、模型、字段、遮盖与读取| shared
    claude -->|模型、排序、字段、读取与遮盖| shared
    codex -->|模型、排序、字段、读取与遮盖| shared
    replay -->|离线加载与组装| codex
    replay -->|模型、投影、路由与定位| shared
```

[Claude 目录](../src/claude/catalog.ts)和[Claude 回放](../src/claude/replay.ts)直接使用公共类型。两个原生产品彼此独立，公共层没有指向产品或界面的依赖。实线表示存在运行时导入，虚线表示仅导入类型。服务端通过 esbuild 打包客户端入口，双方运行时通过 HTTP 交换数据。

| 位置 | 当前职责 | 迁移状态 |
| --- | --- | --- |
| [产品路由](../src/shared/provider.ts) | [UED 的 `jump`](../src/ued/observations.ts) 读取 `providerRoutes` 的路径，[Web 产品表](../src/web/client/providers.ts)使用路径和角色并补充名称与文案 | 第一阶段已解除 UED 对 Web 的依赖 |
| [共享目录](../src/shared/catalog.ts) | `TCatalog`、`TSessionInfo` 与 `TSelectedTarget` 限定产品、候选和加载目标 | 第二阶段已将目录契约从 Codex 的 SQLite 和文件枚举实现中分离 |
| [回放数据](../src/shared/replay.ts)与[展示投影](../src/shared/projection.ts) | `TReplay` 供构造和关联使用，`projectReplay` 与 `projectLine` 输出可展示的数据 | 第二阶段已分离内部判别字段与现有公开字段 |
| [解析线程](../src/web/server/worker.ts)、[缓存](../src/web/server/cache.ts)与 [HTTP](../src/web/protocol.ts) | `TWorkerLoaded` 带版本信息，缓存按 `TSlotState` 管理任务，浏览器接收 `ILoaded` | 第二阶段已区分线程、缓存与 HTTP 契约 |
| [Codex 回放组装](../src/codex/replay.ts) | `buildReplay` 在产品内调用轮次和关系算法 | 第三阶段已移除 UED 对回放目录的依赖 |
| [回放客户端](../src/replay/client.ts)、[链接检查](../src/replay/view.ts)与 [Worker 搜索](../src/web/server/worker.ts) | `matchLine` 和 `search` 复用同一个位置匹配函数，`localLink` 和 `mount` 使用严格的链接解析 | 第四阶段统一了定位规则，保留各入口的校验差异 |

两类 Worker 各有一条显式启动链。[解析入口](../src/web/server/worker-entry.mjs)通过 `tsImport` 加载 [`web/server/worker.ts`](../src/web/server/worker.ts)，[窗口索引入口](../src/ued/indexer.mjs)加载 [`ued/catalog.ts`](../src/ued/catalog.ts) 中的 `indexWindow`。这两条路径都在各自目录内。检查依赖时还要单独检查 `new Worker` 的 URL 和打包入口。

## 2. 目录结构与依赖方向

```text
src/
├── shared/
│   ├── catalog.ts       会话目录、原生目录排序、加载目标与会话键
│   ├── replay.ts        内部回放与展示数据模型
│   ├── projection.ts    HTTP 和离线页面共用的展示投影
│   ├── provider.ts      产品标识、角色与路由
│   ├── locator.ts       来源、行号与内容块定位
│   ├── fields.ts        宽松的 JSON 字段读取
│   ├── privacy.ts       单行内容的公共遮盖规则
│   └── node/
│       ├── errors.ts    读取异常
│       └── source.ts    普通文件的版本标记
├── codex/               Codex 原生解析与回放组装
├── claude/              Claude Code 原生解析与回放组装
├── ued/                 宿主观察与原生证据关联
├── replay/              回放界面与离线导出
└── web/
    ├── client/          浏览器导航、会话侧栏、在线样式与模板
    ├── server/          HTTP 服务、产品请求处理、快照缓存与解析 Worker
    └── protocol.ts      两端共用的目录、回放和查询响应类型
```

| 使用方 | 允许依赖的工程模块 | 边界 |
| --- | --- | --- |
| `shared/` 顶层 | 同层纯数据与纯函数 | 禁止反向导入产品、Web、回放界面及 `shared/node`，不初始化 DOM 或访问本机资源 |
| `shared/node/` | 公共纯模块和同层 Node 能力 | 不依赖产品和界面，不自行决定某个路径能否读取 |
| `codex/`、`claude/` | 各自内部模块与公共模块 | 各自发现、校验、重建并生成 `TReplay`，两种原生解析互不依赖 |
| `ued/` | 公共模块和两种原生来源的读取、回放入口 | 允许 `ued/native.ts` 核验原生记录，宿主观察主动引用纯路由定义，解除对 Web 的依赖 |
| `replay/` | 界面使用公共纯模块，离线构建入口额外使用 Codex | `client.ts`、`stream.ts`、`view.ts` 可进浏览器包，`build.ts` 仅在 Node 运行 |
| `web/client/` | 浏览器使用公共纯模块、HTTP 类型与回放界面 | 客户端不得直接或间接加载文件系统、SQLite、Worker 实现或产品解析器 |
| `web/server/` | 服务端使用公共模块、HTTP 类型和获准的产品入口 | 各产品分别读取目录，只有解析 Worker 负责调用回放构建函数。服务端不导入浏览器实现 |
| `web/protocol.ts` | 使用公共产品标识与回放展示类型 | 独立声明浏览器可见的字段，不依赖任何一端的实现 |

`pnpm dev` 启动[本地只读服务](../src/web/server/index.ts)。[资源构建](../src/web/server/assets.ts)将浏览器入口打包到内存，组合在线侧栏与回放模板，沿用 `/`、`/app.js` 和 `/app.css` 三个静态路径。页面和 API 共用 `127.0.0.1:4317`。

### ESLint 依赖检查

[ESLint 配置](../eslint.config.js) 直接启用 `eslint-plugin-import` 的 `import/no-restricted-paths`，由 `eslint-import-resolver-typescript` 把 NodeNext 的 `.js` 导入解析到对应的 `.ts` 源文件。两者只用于开发检查。仓库不维护自定义 ESLint 规则。

`zones` 以 `src/` 为基准。`target` 指定使用方，`from` 指定受限来源，`except` 列出相对 `from` 的例外。例如 `{ target: "claude", from: ".", except: ["claude", "shared"] }` 将 Claude 的常规依赖限定在自身和公共层。新增子目录直接沿用父目录的限制。

| 约束 | 执行规则 |
| --- | --- |
| 公共层、产品与界面的方向 | `import/no-restricted-paths` 检查实际文件路径，覆盖目录、子目录、类型导入、再导出和字面量动态导入。`shared/node` 允许依赖公共纯模块，公共纯模块不能反向导入 |
| 特定模块的入口 | [入口清单](../eslint/imports.js) 中的 `entries` 记录产品、服务端及离线入口，`integration` 记录测试入口。目录例外只对指定的调用文件生效。ESLint 核心规则 `no-restricted-imports` 核对导出原名及类型限制，防止从同一文件夹带其他符号 |
| 浏览器与 Node 隔离 | `web/server/` 在 Node 中运行，目录内的导入按调用方授权。`web/client/` 与 HTTP 协议按浏览器代码检查，禁止导入服务端模块。`import/no-nodejs-modules` 拦截 Node 内置模块，`no-restricted-globals` 限制 Node 全局变量 |
| 非标准加载入口 | TypeScript ESLint 的 `consistent-type-imports` 和 `no-require-imports` 要求显式导入类型和使用 ES 模块。核心规则 `no-restricted-syntax` 补充约束计算路径、受限入口的再导出、`tsImport` 和 `new Worker(new URL(...))` 的目标 |

**产品入口按调用方授权。** [Codex 组装模块](../src/codex/replay.ts)在本产品内引用 `isCall`、`localStart`、`relate` 和类型 `IRelation`、`TEvidence`、`ISourceFile`。仅 `replay/build.ts`、`web/server/worker.ts` 和 `ued/native.ts` 可跨目录调用 `buildReplay`。Codex 回放测试从同一目录导入实现。第三阶段已移除全部临时放行项。

**验证与升级。** 目录检查依赖成功的模块解析。`pnpm check` 同时运行 TypeScript 和 `import/no-unresolved`。[规则测试](../eslint/architecture.test.js) 在临时目录创建可解析的目标文件，核验分区间的依赖方向、混合导入和 Worker 入口，再用 TypeScript AST 逐项核对业务与集成测试入口清单，发现不再使用的授权。

当前 `eslint-plugin-import@2.32.0` 的 ESLint 同伴依赖声明只到 9。[pnpm 配置](../pnpm-workspace.yaml) 只对已实测的 `2.32.0` 与 `eslint@10.17.0` 组合设置例外。升级时先检查插件声明，重新运行 `pnpm peers check`、`pnpm check` 和规则测试。上游支持项目版本后移除该例外。

## 3. 核心契约与分支选择

**同一契约的不同分支只要有字段差异，就使用判别联合。** 协议、产品或状态决定某个字段能否存在、是否必需、类型或含义时，将该字段移入对应分支。只把含义、单位和约束一致的字段放入公共部分。分支内部确实可能缺失的数据仍可选，如旧版 Codex 记录没有 `ordinal`。不要用一组可选字段表示互斥状态。

优先复用已有的 `provider`、`kind`、`type`、`action` 等字面量。现有字段无法可靠区分时，由知道来源的构造方加内部标记。消费端先收窄再访问专属字段。互斥字段可用 `?: never` 排除，穷尽分支后可用 `never` 校验遗漏。对外 JSON 只输出既有字段，读取旧数据时仅恢复有充分依据的判别信息。

### 三种标识各有用途

| 概念 | 合成示例 | 有效范围 |
| --- | --- | --- |
| 会话目录项 `TSessionInfo.id` | Claude 子代理 `123e4567-e89b-12d3-a456-426614174000~demo01`，UED 会话 `claude~demo01` | 当前产品内的目录和路由 |
| 分支 `TBranch.id` | Codex 物理 ID `123e4567-e89b-12d3-a456-426614174001` | 当前会话的可选分支，可能与逻辑线程 ID 不同 |
| 服务端会话缓存键 | `ued:claude~demo01` | 区分不同产品的同名会话，仍需核对分支和版本 |

快照另有服务端签发的随机 UUID。同一会话刷新后可以持有新的快照 ID。`A`、`S1`、`W1` 等来源短名只在各自快照内有效。

### 目录的产品与条目必须一致

| 目录类型 | 判别依据 | 字段约束 |
| --- | --- | --- |
| `TCatalog` | `provider` | `TCodexCatalog`、`TClaudeCatalog` 和 `THostCatalog` 的 `items` 分别只含本产品条目。Codex 有 `degraded: boolean`，Claude 和 UED 固定为 `false` |
| `TCodexSession` | `provider: "codex"` | 文件候选为 `[]` 或 `[IFileBranch, ...IFileBranch[]]`。无候选时无首选，有多个时首选也可能缺失。`child: true` 可能只有来源标记、没有 `parent`，归档状态与是否子线程独立 |
| `TClaudeSession` | `provider: "claude"`，再按 `child` 和候选状态区分 | 主会话无 `parent`，子代理必有 `parent`。两者均未归档。正常时有一个文件分支和首选 ID，冲突时为 `branches: []` 且没有首选 |
| `THostSession` | `provider: "ued"`，再按 `kind` 的 `session`、`window`、`changes` 区分 | 恰有一个宿主分支 `[IHostBranch]`，首选 ID 等于目录键，无父线程和归档。窗口用 `run` 表示启动时间，普通会话使用工作目录，仅文件追踪的入口不需要工作目录 |
| `TDirectory`、`TSessionRow` | 按请求路由确定产品，按各分支投影 | 仅 Codex 的目录响应可能带 `current`。窗口在 HTTP 边界将 `run` 投影回 `cwd`，并保留 `child: true` 的列表分组行为。浏览器只接收分支 ID 数组 |

[目录模型](../src/shared/catalog.ts)中的 `branches` 保存文件分支或宿主分支。[HTTP 协议](../src/web/protocol.ts)分别声明 `TCodexRow`、`TClaudeRow` 和 `TUedRow`，其中 `branches` 只保存 ID。`TDirectory<"claude">` 对应 `IClaudeDirectory`，`TSessionRow<"claude">` 对应其中的一条 `TClaudeRow`。浏览器在切换产品时可以省略类型参数，接受三种响应。请求路径已指明产品，目录响应中省略 `provider`。

### 用判别联合约束定位值

[`TBranch`](../src/shared/catalog.ts) 通过 `kind` 区分本机文件与宿主入口。有 `preferred` 时，它必须指向一个候选分支的 `id`。宿主分支复用 `id`，无需额外维护与它相等的 `path` 或 `key`。

```typescript
/** 可通过本机文件打开的原生会话分支 */
export interface IFileBranch {
	/** 分支来源类别 */
	kind: "file";

	/** 文件分支标识，Codex 物理 ID 如 `123e4567-e89b-12d3-a456-426614174001` */
	id: string;

	/** 经目录核验的本机文件绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl` */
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

三个产品的请求处理函数各自核准分支，在调用 `cache.load` 时直接构造 `TSelectedTarget`。[缓存](../src/web/server/cache.ts)通过 `cacheKey` 调用共享的 `sessionKey` 生成会话键。原生会话的 `id` 与分支物理 ID 分开保存，宿主直接复用已核准的目录键。

```typescript
import type { TBackend, TProvider } from "./provider.js";

/** 已核准的加载目标 */
export type TSelectedTarget = {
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
 * @param provider 请求路由所属产品
 * @param id 逻辑线程、Claude 会话或宿主目录标识
 * @returns Codex 沿用线程 ID，其他产品加前缀，如 `ued:claude~demo01`
 */
export function sessionKey(provider: TProvider, id: string): string {
	return provider === "codex" ? id : provider + ":" + id;
}

/**
 * 根据已核验的目标选择缓存键，宿主复用唯一的分支 ID
 * @param target 核准的回放目标
 */
function cacheKey(target: TSelectedTarget): string {
	return sessionKey(target.provider, target.provider === "ued" ? target.branch.id : target.id);
}
```

`kind === "file"` 时才能访问分支的 `path`。缓存查找可复用的加载任务或快照时，除会话键外还要比较分支、宿主范围和可用的版本信息。已经加载的快照按令牌查询，查询时另核对会话键。

| 构造或消费位置 | 当前行为 |
| --- | --- |
| [Codex 目录](../src/codex/catalog.ts) | `readCatalog` 排除物理 ID 冲突。`preferredBranch` 对单候选默认选中。多候选只比较状态库 `rollout_path` 与已枚举文件的规范化文件名，忽略目录、大小写和 `.zst` 后缀 |
| [Claude 目录](../src/claude/catalog.ts) | `readClaudeCatalog` 为主会话和子代理生成 `file` 分支。重复 ID 保留目录项和父子关系，清空候选和首选值 |
| [UED 目录](../src/ued/catalog.ts) | `HostDirectory.catalog` 通过 `row` 为后端会话、`window~…` 窗口及 `changes~…` 文件追踪入口生成 `host` 分支，`preferred` 沿用目录键 |
| 服务端目录投影 | [`codexRow`](../src/web/server/codex.ts) 保留所有物理分支 ID，[`claudeRow`](../src/web/server/claude.ts) 区分唯一文件与冲突项，[`uedRow`](../src/web/server/ued.ts) 按宿主入口类别填写 `cwd` |
| [缓存加载](../src/web/server/cache.ts) | `ReplayCache.load(target, signal)` 根据目标推导会话键。`sameBranch` 核对产品、分支 ID 与类别，文件分支还要比较路径 |

HTTP 选择顺序保持不变。空候选直接返回 `404 not-found`。有候选时按 `branch ?? preferred` 选择，未能确定或显式传空串时返回 `409 choose-branch`，指定未知 ID 返回 `404 not-found`。浏览器打开链接时先按 `physical || item?.preferred` 处理空串。对仍在索引、尚未列出的宿主后端会话，浏览器还可用自身 ID 请求核验。不能将两个入口的回退规则合并。任何客户端传入的路径都不能直接用于读取文件。

### 在线、离线与线程消息

| 所在位置 | 数据形态 | 边界 |
| --- | --- | --- |
| [Codex 文件读取](../src/codex/rollout.ts) | `readSnapshot` 返回 `ISnapshot`，含 `file: IRollout` 与 `raw: Buffer` | 原文字节与行元数据由 Codex 持有，读取历史前缀时按解压后的字节数截取 |
| [解析线程](../src/web/server/worker.ts) | `TWorkerLoaded` 包含产品、内部回放和 `stamps: Map<string, string>`，Claude 主会话另有 `children` | `load` 缓存可查询的整行记录，再清空时间线中各引用的 `raw` |
| [服务端缓存](../src/web/server/cache.ts) | `ISlot` 按 `TSlotState` 持有任务、已加载结果或失败原因 | `ReplayCache.load` 使用 `projectReplay` 构造 `ILoaded`，`record` 使用 `projectLine` 返回 `TDisplayLine`。版本表留在服务端 |
| [HTTP 协议](../src/web/protocol.ts) | `TDirectory`、`TSessionRow`、`ILoaded`、`TSnapshotResult` | `ILoaded` 只有 `snapshot` 和 `replay: TDisplayReplay`。目录隐藏分支路径，详情中的 `TDisplayOrigin.path` 仍供来源展示和编辑器跳转 |
| [离线构建](../src/replay/build.ts) | `renderPage` 接收 `TReplay`，将 `projectReplay` 的结果和 `name` 嵌入 HTML | 保留经过保护的行正文，离线查看无需解析线程或快照令牌 |
| [回放客户端](../src/replay/client.ts) | `mount` 接收 `TDisplayReplay`，可选的 `IReplayReader` 组合 `TReadRecord` 和搜索方法 | 在线由 [`remote`](../src/web/client/app.ts) 绑定快照，离线直接使用内嵌的可展示记录 |

### 回放中的五个判别联合

[内部回放](../src/shared/replay.ts)的 `TReplay.files` 列出本次采用的来源。客户端按 `TDisplayOrigin.label` 建立索引。沿 `rounds`、`entries`、`lines` 取得记录后，使用 `line.source ?? round.source` 确定来源。以下判别字段由各产品在构造时写入。

| 联合类型 | 判别字段 | 分支独有的约束 |
| --- | --- | --- |
| `TReplay` | `provider` | 内部必填产品标识。Codex 的展示数据沿用省略标识的格式。[Claude](../src/claude/replay.ts) 必有 `standaloneAgent: boolean`，其他产品禁止携带。UED 固定 `version: "ACP"` |
| `TRound` | `role` | `native` 是原生轮次。仅 `host` 包含必填的分组标题和 `kind`，包括 `session`、`load`、`resume`、`prompt`、`files`、`window`。普通窗口日志也可以生成多个请求分组 |
| `TEntry` | `origin` | `native` 可带 `peer` 和 `time`，`window` 可带 `clock`，两者可有 `duration`。`history` 可有 `time`，`files` 和 `gap` 无时间。身份冲突可将事件分类 `kind` 改为 `ued_gap`，不改变来源。双向链接和说明可出现在各分支 |
| `TOrigin` | `role` | 原生主链 `main`、附属子代理 `agent`、独立子代理 `standalone` 和宿主附加的原生证据 `evidence` 持有 `thread`。仅附属子代理带 `agent` 显示名。窗口日志 `window` 存窗口键，结构化文件 `structured` 的 `key` 存目录键或外层会话 ID |
| `TRecordLine` | `sourceKind` | `codex` 物理行可有 `ordinal`，`claude` 可有从 0 开始的 `block`。`window` 保留物理行号和字节偏移。`structured` 使用来源内序号、`offset: 0` 和必填的 `location`。后两者均有 `projected: true` |

一个条目可以同时引用窗口行、原生块和文件批次。[双向关联测试](../src/ued/server.test.ts) 覆盖了这种组合。`TReplay.provider` 决定回放的主视角，每一条引用仍保留自己的判别值。`addSource` 按路径复用来源，重新分配的短名不能用来反推来源类别。

**兼容现有 JSON。** [`projectReplay`](../src/shared/projection.ts) 逐层构造 `TDisplayReplay`、`TDisplayOrigin`、`TDisplayRound`、`TDisplayEntry` 和 `TDisplayLine`。它把窗口的 `window` 和结构化来源的 `key` 映射回 `thread`，去掉 `role`、`origin` 与 `sourceKind`，保留原有的 `provider` 缺省行为。展示投影保留条目上的块下标，按行查询由 Worker 在缓存整行时去掉块下标。浏览器依据 `projected`、`location` 等可见字段展示数据。没有 `ordinal` 和 `block` 的旧物理行只能显示为普通行。

### 加载请求、回复与缓存状态

| 位置 | 判别依据 | 必需字段与限制 |
| --- | --- | --- |
| [解析请求](../src/web/server/worker.ts) | `TQuery` 先按 `action`，再对 `load` 按 `provider` 收窄 | `record` 只需文件短名和行号，`search` 只需检索词。加载 Codex 必有会话路径和原生会话根目录，Claude 必有会话路径和 `claudeHome`。两者可附带 `sources`。UED 必有目录键、`sources` 和 Codex 会话根目录，可选 `claudeHome`，无文件路径 |
| 加载成功 | `TWorkerLoaded` 按 `provider` 区分，Claude 再按 `replay.standaloneAgent` 区分 | 各分支持有对应的回放和版本表。仅 Claude 主会话要求 `children: string`，空字符串表示无法确认目录版本，不能当作字段不存在 |
| [线程回复](../src/web/server/worker.ts) | `TReply<T>` 按 `ok` 区分成功与失败 | 成功必有结果，失败必有错误码。缓存的 `ask<Q extends TQuery>` 通过 `TResult<Q>` 推导结果，`load`、`record`、`search` 分别对应 `TWorkerLoaded`、`TRecordLine` 和 `Record<string, number>` |
| [缓存项](../src/web/server/cache.ts) | `ISlot` 组合 `TSelectedTarget` 与 `TSlotState` | `loading` 有共享加载任务，`ready` 持有回放和版本表，`failed` 保留失败原因。已成功的线程仍可失败，关闭或淘汰时移出缓存并终止线程 |

```typescript
/** 解析线程对单次命令的回复 */
export type TReply<T> = {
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

[`ask`](../src/web/server/cache.ts) 每次创建独立的 `MessageChannel`，把命令和回复端口组成 `IRequest` 交给解析线程。[`handle`](../src/web/server/worker.ts) 将结果或约定错误码送回该端口，随后关闭端口。主线程在自己的运行环境中根据错误码重新构造 [`ReadFailure`](../src/shared/node/errors.ts)。跨线程传递的数据不依赖对象原型或 `instanceof`。

### 产品内部跨文件传递的联合

- **Codex**　[记录解析](../src/codex/rollout.ts)的 `TEvidence` 先按 `type` 区分记录类别，再按 `kind` 读取专属字段。调用与返回可有 `ref`，正常结束的轮次可有 `duration`，命令执行可有 `exit`，子代理活动可有 `peer`。未识别的完成事件或用量记录仍可能带有用于核验历史边界的 `owner`。历史片段 `ISegment` 始终由文件和前缀长度组成，保持本产品内的接口。
- **Claude Code**　[文件枚举与读取](../src/claude/source.ts)的 `TClaudeFile` 按 `kind` 区分主文件和子代理文件，只有子代理文件携带必填的 `agentId`。`TClaudeSource` 按 `role` 区分主会话、独立打开的子代理和随主会话附带的子代理。附属子代理必有显示名和经核验的 `meta`。独立打开时允许缺少 `meta`，存在时 `toolUseId`、`metaPath`、`metaStamp` 必须成组出现。
- **UED**　窗口索引、协议配对、证据匹配和文件变更分别由各自的状态决定字段。

| 联合类型 | 区分方式 | 字段与行为 |
| --- | --- | --- |
| [`TWindowLog`](../src/ued/catalog.ts) | 按 `state` 区分 `pending`、`ready`、`failed` | 仅就绪窗口持有 `sessions`，空数组表示索引成功但未发现会话。失败窗口保留不可读状态 |
| [`TFrame`](../src/ued/protocol.ts) | 按 `type` 区分 `Request`、`Response`、`Notification` 和 `Gap` | 请求和响应必须有编号，通知允许缺少编号。请求和通知使用 `kind: "params"`，响应为 `result` 或 `error`。缺口保留 `gap` 原因和空正文，标记 `masked: true`，不参与配对 |
| [`TObservation`](../src/ued/observations.ts) | 按 `kind` 区分工具、消息、权限和文件变更 | 窗口记录需要 `scope` 与 `history`。变更记录需要 `path` 和 `fileEntry`。工具可带关联证据，消息增量也可能携带路径和补丁 |
| [`TNativeMatch`](../src/ued/native.ts) | 按 `backend` 和 `kind` 区分 | Claude 只索引工具，可有名称、至多一个路径和可唯一归属的补丁。Codex 的工具和消息没有路径，文件变更可有多条路径。权限请求按工具 ID 关联 |
| [`TChangeFile`](../src/ued/changes.ts) | 先按 `available`，再按 `schemaVersion` 收窄 | 索引不可用时保留告警和 `fileIndex: -1`。版本 2 支持独立基线与批次分片，版本 3 内嵌基线和批次。有效索引内的单个文件仍可能有告警 |

同一分支中可独立缺省的元数据保留原义，如 `IHistoryRow.transcript`。字段组合完全一致的结果（如 `ISearchResult`、`IChangeResult`）继续使用各自的接口。

## 4. 声明、函数与类的归属

公共契约由 `shared/` 定义，文件发现、输入校验和失败处理留在对应业务模块。下面按职责列出公共能力和保留在产品内的实现。

### 公共模块

| 当前文件 | 主要声明或函数 | 职责 |
| --- | --- | --- |
| [`shared/catalog.ts`](../src/shared/catalog.ts) | `IFileBranch`、`IHostBranch`、`TBranch`、`TSessionInfo`、`TCatalog`、`TSelectedTarget`、`sessionKey` | 声明产品专属的目录、条目及核准的加载目标，统一会话缓存键格式 |
| [`shared/replay.ts`](../src/shared/replay.ts) | `TRecordLine`、`TEntry`、`TRound`、`TOrigin`、`TReplay` 与对应的 `TDisplay…` 类型 | `TNativeOrigin`、`TNativeRound`、`TNativeEntry` 描述原生来源、轮次和条目。单个条目可同时引用 `IClaudeLine` 和其他来源的记录 |
| [`shared/projection.ts`](../src/shared/projection.ts) | `projectReplay`、`projectLine` 与内部的 `projectOrigin`、`projectRound`、`projectEntry` | 将内部判别联合逐层投影为展示数据，保留原始快照供缓存和关联使用 |
| [`shared/provider.ts`](../src/shared/provider.ts) | `TBackend`、`TProvider`、`IProviderRoute`、`providerRoutes`、`matchProvider`、`providerFor`、`isRouteId` | `TBackend` 仅含 `codex` 和 `claude`，通过 `type TProvider = TBackend \| "ued"` 扩展为全部产品。Web 的 `providers` 组合公共路径、角色与本地的名称、空状态文案 |
| [`shared/privacy.ts`](../src/shared/privacy.ts) | `protectLine`、`IProtectedLine` 和内部过滤规则 | 未触发遮盖时原样保留文本，触发时保留块位置和 `masked` |
| [`shared/node/errors.ts`](../src/shared/node/errors.ts) | `ReadFailure` | 保留错误码和物理行号，未定位时行号为 0 |
| [`shared/node/source.ts`](../src/shared/node/source.ts) | `sourceStamp` | 保留 `dev:ino:size:mtimeNs:ctimeNs` 的顺序和纳秒精度，无法确认普通文件时返回空字符串。Claude 的目录摘要 `childStamp` 仍由 Claude 生成 |

`shared/provider.ts` 只维护一份产品到路径和角色的映射。路由按 `TProvider` 索引，原生核验只接受 `TBackend`。浏览器导航使用 `providerFor`，未匹配时回到 Codex 以兼容旧链接。服务端和回放链接使用 `matchProvider`，只接受已注册的路径前缀。`isRouteId` 校验单个标识的字符范围，目录负责核验归属。UED 的 `jump` 直接使用公共路径构造链接。`IProviderInfo` 中的界面配置留在 Web。新增宿主产品时，不能自动扩大 ACP 原生后端的取值范围。

`protectLine` 根据记录内容识别压缩上下文，调用方无需传入产品标识。公共规则保留对 `compacted`、`compact_boundary` 与 `isCompactSummary` 的统一保护，不按当前产品缩小范围。依赖产品语义的附加处理留在原处，包括各产品的标题筛选、[ACP 正文过滤](../src/ued/protocol.ts) 和 [UED 补丁遮盖](../src/ued/changes.ts)。

### 多处共用的排序、定位和字段读取

| 公共实现 | 调用位置 | 规则与边界 |
| --- | --- | --- |
| [原生目录排序](../src/shared/catalog.ts) | [Codex](../src/codex/catalog.ts) 和 [Claude](../src/claude/catalog.ts) 的 `items.sort(byActivity)` | `byActivity` 仅接受 `TNativeSession`，按时间降序，同时间按 ID 升序。UED 仅按时间降序，同时间保留插入顺序 |
| [记录定位](../src/shared/locator.ts) | [客户端](../src/replay/client.ts)的 `render`、`matchLine` 与 `mount`、[链接检查](../src/replay/view.ts)的 `localLink`、[Worker](../src/web/server/worker.ts) 的 `search` | `parseSearchLocator` 允许省略来源，`parseLinkLocator` 要求来源与正行号。`TLocator` 表示检索位置。`matchesLocator` 优先使用记录的实际来源，块下标从 0 开始。语法不匹配返回 `undefined`，普通检索继续按字面文本匹配 |
| [宽松字段读取](../src/shared/fields.ts) | [Claude 事件](../src/claude/events.ts)、[Codex 关联](../src/codex/relations.ts)、UED 的[协议](../src/ued/protocol.ts)、[原生核验](../src/ued/native.ts)、[观察](../src/ued/observations.ts)和[文件变更](../src/ued/changes.ts) | `fields` 返回 `TFields`，即 `Record<string, unknown>`。除 `null` 和数组外的对象保留原引用，其余输入每次返回新的空对象。必填字段仍由各解析器校验 |

### 业务模块与入口

| 所有者 | 主要声明、函数或类 | 职责和变更 |
| --- | --- | --- |
| [Codex 目录](../src/codex/catalog.ts)、[文件解析](../src/codex/rollout.ts)与[来源加载](../src/codex/source.ts) | `readCatalog`、`rolloutFilename`、`IRollout`、`TEvidence`、`ICall`、`IResult`、`ITurnStart`、`TTurnEnd`、`ISourceFile`、`readSnapshot`、`scanRollouts`、`findRollout`、`loadSession`、`iterateLocalSession` | 核对逻辑线程与物理文件，处理压缩读取、历史前缀和直属子代理验证 |
| [Codex 轮次](../src/codex/reconstruct.ts)与[关联](../src/codex/relations.ts) | `ISegment`、`history`、`localStart`、`isCall`、`reconstruct`、`IRelation`、`relate` | 保留继承边界、同轮配对、重复与冲突规则 |
| [Codex 回放组装](../src/codex/replay.ts) | `buildReplay` 及私有 `lineOf`、`content`、`preview`、`entriesFor` | 生成 `TCodexReplay`，保持来源读取、轮次重建和条目组装在 Codex 内部完成 |
| [Claude 目录](../src/claude/catalog.ts)与[来源加载](../src/claude/source.ts) | `TClaudeFile`、`IMainFile`、`TClaudeSource`、`readClaudeCatalog`、`scanClaude`、`agentMeta`、`childStamp`、`loadClaudeSession` | 核对会话身份、子代理派发与回执，维护正文、元数据和子代理目录版本 |
| [Claude 事件](../src/claude/events.ts)与[回放](../src/claude/replay.ts) | `reconstructClaude`、`buildClaudeReplay` | 按输入分组和内容块配对，生成 `TClaudeReplay`，区分附属子代理和独立打开的子代理 |
| [UED 目录](../src/ued/catalog.ts) | `HostDirectory`、`IHistoryRow`、`TWindowLog`、`IHostSources`、`validId`、`windowFrames`、`indexWindow` | `catalog` 提供渐进目录，`ready` 等待索引，`sources` 确定关联范围，`close` 停止索引线程 |
| [UED 协议](../src/ued/protocol.ts)与[观察](../src/ued/observations.ts) | `TFrame`、`parseProtocol`、`TObservation`、`IToolObservation`、`addSource`、`jump`、`appendWindow` | 保留连接方向、请求区间、SDK 映射及跳转定位 |
| [UED 原生核验](../src/ued/native.ts)与[回放](../src/ued/replay.ts) | `TNativeMatch`、`readNative`、`nativeIndex`、`buildHostReplay`、`observeNative` | 在 `THostReplay` 和 `TNativeReplay` 两个视角间核验匹配并补充关联证据 |
| [UED 文件变更](../src/ued/changes.ts)与[覆盖核对](../src/ued/coverage.ts) | `IChangeIndex`、`TChangeFile`、`IChangeBatch`、`listChanges`、`readChanges`、`coverage` | 保留分片代次、路径核对、补丁遮盖与唯一覆盖范围判定 |
| [回放客户端](../src/replay/client.ts) | `mount`、`resetReplay`、`IReplayReader` | 协调筛选、条目选择和阅读位置恢复，按需向在线服务取行 |
| [时间线](../src/replay/stream.ts) | `groups`、`hostGroups`、`group`、`hostGroup`、`linkedHost`、`tile` | 按原生执行或宿主观察分组，渲染条目和关联标记 |
| [回放视图](../src/replay/view.ts) | `get`、`el`、`icon`、`setupIcons`、`clock`、`duration` | 封装模板元素、图标和本地时间显示，在线界面可直接复用 |
| [来源面板](../src/replay/view.ts) | `TReadRecord`、`clearRecord`、`restoreRecord`、`inspect`、`setupCode` | 管理按行读取、取消和恢复，以及原文的显示与复制 |
| [离线构建](../src/replay/build.ts) | `run`、`renderPage` | 在 Node 中将脚本、样式和经过投影、转义的回放数据嵌入单个 HTML |
| [Web 服务](../src/web/server/index.ts)与[静态资源](../src/web/server/assets.ts) | `createApp`、`assets` | 校验本机请求，分派产品路由，提供页面资源，服务关闭时释放缓存 |
| [Codex](../src/web/server/codex.ts)、[Claude Code](../src/web/server/claude.ts) 与 [UED](../src/web/server/ued.ts) 接口 | `createCodexApi`、`createClaudeApi`、`createUedApi` | 各自维护目录，转换列表字段，核对分支并请求加载 |
| [快照查询](../src/web/server/snapshot.ts) | `querySnapshot` | 检查快照令牌、搜索词、文件短名和行号，将请求交给缓存 |
| [快照缓存](../src/web/server/cache.ts)与[解析线程](../src/web/server/worker.ts) | `ReplayCache`、`ISlot`、`TSlotState`、`ask`、`TQuery`、`TWorkerLoaded`、`TReply`、`TResult` | 主线程共享任务、管理令牌并投影响应，解析线程重建时间线、保存可查询正文并执行检索 |
| [Web 导航](../src/web/client/app.ts)与[目录界面](../src/web/client/library.ts) | `route`、`openSession`、`remote`、`setupLibrary`、`switchLibrary`、`updateDirectory`、`mark` | 浏览器管理导航、目录状态和快照查询，挂载公共回放界面 |

`ReplayCache` 与 `HostDirectory` 分别拥有可释放的线程和跨请求状态，保留独立的类。`createApp` 始终创建 `ReplayCache`，仅在配置 `uedHome` 时创建 `HostDirectory` 并传给缓存。服务关闭时由 `ReplayCache.close()` 关闭已启用的目录并释放快照。新功能只有在需要持有状态、约束操作顺序或管理资源时才优先考虑类。解析、转换和比较使用具名函数。

### 同名实现的取舍

同名声明限于各自模块，跨模块契约由明确的公共入口导出。若两个产品需要交换信息，先定义能准确表达双方语义的公共模型，避免通过别名或再导出引入对方的内部类型。

| 名称 | 保留差异或限定复用范围的理由 |
| --- | --- |
| `TEvidence`、`IEvidence`、`ISegment` | Codex 的 `TEvidence` 表示单条物理记录，Claude 的 `IEvidence` 是整份文件的关联索引。Codex 的 `ISegment` 表示历史片段，UED 的 `ISegment` 持有活动请求集合与 SDK 初始化帧。`TEvidence` 的使用范围已收回 Codex 目录 |
| `TRow`、`object` | Codex 的 SQLite 行使用 `SQLOutputValue`，保留其类型。UED 变更行使用 `TFields`。Codex `rollout.object` 对非法输入抛出 `ReadFailure("shape")`，不能换成宽松字段读取 |
| `caption`、`text` | Codex 与 Claude 的标题过滤规则不同。UED 先检查遮盖，再限制为 300 个码元，历史标题另截到 100。Claude 的 `text` 不截断。[UED 观察](../src/ued/observations.ts) 单次提取最多 8192 个 UTF-16 码元，连续消息分块合并后最多保留 64000 个 |
| `decode`、`read`、`unique`、`children` | Codex 验证文件首行和序号，Claude 逐行核对会话与代理身份，UED 将损坏的协议行保留为缺口。Codex 找不到文件时抛错，UED 可保留缺少原生证据的观察。文件枚举、前缀读取和子代理遍历分别保留 |
| `identifier`、`validId` | UED 协议与原生匹配共用[产品内的 `identifier`](../src/ued/identifier.ts)。单个会话 ID、组合目录键与协议对象 ID 允许的字符和长度不同 |
| `collect`、`connect`、`content`、`preview`、`payload`、`project`、`record`、`row` | 目录采样、记录解码、条目组装、证据关联的输入和副作用不同。只抽出已验证等价的字段读取，其他函数保留在调用方附近 |
| `label`、`jump`、`search`、`drag`、`observe` | 文件编号与文本校验、界面跳转与链接生成、输入防抖与记录匹配、不同面板的拖动、版本采集与页面轮询各有独立语义 |

### 新增声明和模块的判断顺序

1. **确定归属。** 先放在负责校验输入、决定失败行为的模块。仅一个调用方的类型跟随调用方，整份文件内部使用的函数保持私有。
2. **核对复用条件。** 跨模块契约或多个实现的输入范围、返回值、错误、顺序和资源所有权都一致时，提取到对应的业务文件。例如 `byActivity` 可供两个原生目录共用，UED 的同时间排序仍归宿主决定。
3. **判断是否新增文件。** 现有文件能承担同一职责时直接复用。需要隔离运行环境、解除反向依赖，或出现可独立测试的新职责时再拆分。例如把 `sourceStamp` 放到 `shared/node`，让读取文件元数据的依赖止于服务端。避免将无关能力集中到 `utils.ts` 或 `types.ts`。
4. **命名与导出。** 接口用 `I` 前缀，类型别名用 `T` 前缀，类用职责名，函数名体现操作。仅导出实际跨文件使用的符号，纯类型通过 `import type` 引用，沿用 NodeNext 的 `.js` 导入路径及[源码注释规范](../AGENTS.md)。

## 5. 从目录到一条来源记录

### 三种产品的请求流程

从 [`createApp`](../src/web/server/index.ts) 的 `switch` 选择一个产品，跟进对应文件的请求处理函数。先看它如何读目录，再对照[服务端目录项](../src/shared/catalog.ts)和[浏览器目录行](../src/web/protocol.ts)，最后看它将哪个分支交给 `cache.load`。

| 产品与列表请求 | 目录字段如何转换 | 详情请求如何选择来源 |
| --- | --- | --- |
| [Codex](../src/web/server/codex.ts) · `/api/sessions` | [`readCatalog`](../src/codex/catalog.ts) 生成 `TCodexSession`，`codexRow` 将各物理文件的 ID 写入 `TCodexRow.branches` | 路径中的 `threadId` 指向逻辑线程，查询参数 `branch` 指定物理文件 ID。无首选且有多个候选时等待用户选择 |
| [Claude Code](../src/web/server/claude.ts) · `/api/claude/sessions` | [`readClaudeCatalog`](../src/claude/catalog.ts) 生成 `TClaudeSession`，`claudeRow` 将子代理的父会话 ID 写入 `TClaudeRow.parent` | 主会话和子代理各自按完整 ID 匹配唯一文件。若多个项目出现同名副本，列表仍保留该项，详情返回 404 |
| [UED](../src/web/server/ued.ts) · `/api/ued/sessions` | [`HostDirectory.catalog`](../src/ued/catalog.ts) 生成 `THostSession`，`uedRow` 将会话工作目录、窗口启动时间或空字符串写入 `TUedRow.cwd` | 打开详情前等待 `ready()` 补齐日志索引。只传入已核准的宿主分支，缓存根据目录键查找相关来源 |

以 Claude Code 子代理为例，主会话 ID 为 `123e4567-e89b-12d3-a456-426614174000`，代理 ID 为 `demo01`。在以下两个请求中，子代理都保留完整的组合 ID。

```http
GET /api/claude/sessions/123e4567-e89b-12d3-a456-426614174000~demo01
GET /api/claude/sessions/123e4567-e89b-12d3-a456-426614174000~demo01/records/A/12?snapshot=123e4567-e89b-42d3-a456-426614174003
```

第一个请求打开子代理自己的文件。第二个请求使用详情响应中的 `snapshot`，读取这份回放中来源 A 的第 12 行。示例假设该行可见，两个请求均需携带 `X-Agent-Insights: 1`。可以在 [Claude Code 接口测试](../src/claude/server.test.ts) 中对照主会话和独立子代理的实际加载过程。

### 发现会话与加载回放

1. **发现目录。** [浏览器](../src/web/client/app.ts)通过 `providerFor` 和 `route` 处理哈希路由，把目录地址的 `#` 换成 `/api` 即可请求列表。Codex 和 Claude Code 在列表请求时刷新目录，直接打开详情时按需初始化。UED 先返回已有条目，后台逐个索引窗口。若浏览器从链接打开尚未列出的宿主会话，详情成功后再取目录。
2. **选择分支。** 各产品只从已枚举的目录中选取候选，将 `TSelectedTarget` 交给缓存。以 `#/ued/sessions/claude~demo01` 为例，宿主分支的 `id` 为 `claude~demo01`，缓存生成会话键 `ued:claude~demo01`。Codex 使用裸线程 ID，Claude Code 加 `claude:` 前缀。Claude 子代理保留自己的缓存键，查找宿主范围时归入主会话。
3. **取得快照。** [`ReplayCache.load`](../src/web/server/cache.ts) 在启用 UED 时等待宿主索引，根据会话键、分支、序列化后的宿主范围及来源版本复用已有快照或共享加载任务。加载中的任务尚无版本表。`command` 从核准目标提取产品和 ID，向 [Worker](../src/web/server/worker.ts) 发送 `load` 命令。原生产品用 `query.path` 打开核验后的文件，UED 用 `query.id` 定位宿主入口。
4. **重建时间线。** `assemble` 按产品调用 `buildReplay`、`buildClaudeReplay` 或 `buildHostReplay`。Codex 依次读取已核验的主链和直属子代理，Claude 按文件及内容块重建，UED 投影历史、窗口和文件批次。配置宿主时，原生回放可通过 `observeNative` 补充关联证据。
5. **分发快照。** Worker 的 `load` 完成跨来源关联后，保留可查询的整行记录，清空返回主线程的行正文。每个解析 Worker 只持有一份可查询快照。主线程登记版本表和内部回放，用 [`projectReplay`](../src/shared/projection.ts) 输出展示数据并附上快照令牌。

### 双向关联的证据边界

- **宿主查原生。** [`buildHostReplay`](../src/ued/replay.ts) 先构建独立观察。窗口和仅文件追踪的入口可直接返回。后端会话先核验所选 ID，再查 SDK 映射的候选，一次最多四个。[`readNative`](../src/ued/native.ts) 只打开可信目录中唯一命中的来源，历史中的 `transcriptPath` 仅用于核对文件名。Codex 在目标末端停止读取，并核对首行身份。
- **原生查宿主。** [`observeNative`](../src/ued/replay.ts) 复用已构建的原生回放。以连接、外层会话、请求区间和 SDK 初始化行限定观察范围，再按后端、会话、证据类别与对象 ID 查唯一候选。按需复核工具名、路径或消息全文。历史加载、权限回复和文件监听保留各自含义，不能覆盖原生执行状态。
- **冲突与缺口。** 多候选不自动配对。原生文件缺失或身份冲突时，宿主仍可展示自己的证据与缺口。UED 的 ACP 二次过滤和补丁整段遮盖继续在宿主侧执行，不能从被遮盖的补丁推断完整匹配。
- **版本变化。** 读取窗口日志或核验原生来源时，传到 UED 的 `ReadFailure("changed")` 会中止当前快照。[`readChanges`](../src/ued/changes.ts) 读取变更索引与批次分片失败时可转为告警。[`loadClaudeSession`](../src/claude/source.ts) 关联附属子文件时可跳过抛出 `ReadFailure` 的子文件，独立打开该文件时则向上传递错误。

### 按快照查询与刷新

[`remote`](../src/web/client/app.ts) 把请求绑定到已加载的会话和 `snapshot`。三个产品各自计算会话键，再由 [`querySnapshot`](../src/web/server/snapshot.ts) 处理 `changes`、`search` 和 `records`。缓存同时校验会话键与快照 ID。用 Claude 第 12 行第二个内容块为例，`A:12[1]` 是检索表达式，`A-12-1` 是时间线条目键，`A:12` 是整行正文索引。搜索结果可以是 `{"A-12-1":12}`。同一行的块共用已遮盖正文，各条目单独保留块下标。

| 入口 | 接受的定位值 | 不能丢失的区别 |
| --- | --- | --- |
| 搜索 | `L12`、`A:12[1]`、`W1：L12` | 支持可选来源、全角冒号与块下标。未识别的表达式按普通词检索。HTTP 去除首尾空白后要求长度为 1 至 1024 |
| 会话链接 | `?at=A:12[1]` | 必须有来源、半角冒号和不以零开头的正行号。应用内链接仅允许 `branch`、`at`。首次在线挂载另限定位值最多 64 个码元 |
| 按行读取 | `/records/A/12` 加快照参数 | 来源名由大写字母及可选数字后缀组成，行号为不以零开头的正安全整数。仅允许快照已引用的记录，块下标由界面恢复 |
| 结构化记录 | `data.files[2].batches[0]` | `location` 保存原数组位置，`line` 表示该来源在快照内的序号。禁止把字段位置解释成磁盘行号 |

- **复用与失效。** 三个产品共用最多三份加载任务或快照，按最近使用顺序淘汰。取消一个等待者不影响其他请求。`changes` 核对文件版本、适用的 Claude 子目录摘要和宿主范围。检测到变化先提示，用户刷新成功后替换同分支的旧快照。已失效的令牌返回 `410 expired`。
- **在线与离线。** 在线搜索可匹配标题、正文与授权记录，并复核同一行中选定的工具块。离线搜索使用标题和内嵌原文。`pnpm codex:replay` 仍支持显式指定目录外的末端文件，父级与子代理从本机目录查找。离线页内嵌经过保护的数据并转义脚本内容，Web 继续使用独立脚本和样式。

## 6. 分阶段迁移与验收

四个阶段均已完成，各阶段连同直接导入方、测试和相关 ESLint 授权一起迁移，独立验证和提交。出现回归时先回退该阶段，保留前一阶段可运行的状态。

| 顺序 | 修改范围 | 通过条件 |
| --- | --- | --- |
| 1. 公共基础能力（已完成） | 迁移 `ReadFailure`、`sourceStamp`、`protectLine`。将产品标识、角色及路由移入公共模块，Web 保留界面配置 | 单个运行环境内异常类唯一。文件缺失、压缩记录、遮盖行为和旧链接回归通过，UED 不再导入 Web |
| 2. 共享数据模型（已完成） | 迁移目录、回放、加载与关联判别联合。HTTP 与离线导出共用 [`projectReplay`](../src/shared/projection.ts)。同步 [Claude 目录断言](../src/claude/catalog.test.ts)与 [AGENTS 示例](../AGENTS.md) | 宿主不能取文件路径，目录不能混装来源，错误回复不能带结果。HTTP 和离线 JSON 与已有样本一致 |
| 3. 产品实现归位（已完成） | 将 `buildReplay` 及其私有函数移至 `codex/replay.ts`，移除旧模块。仅向 `ued/native`、`web/server/worker` 和 `replay/build` 开放新的跨目录入口。更新 Codex 回放测试、ESLint 清单、本文及产品 Stage 1、Stage 2、Stage 3 中涉及旧路径的链接 | 已移除 `migration` 清单，UED 不再依赖回放目录。Web、UED 核验和离线导出各自原有的来源读取范围保持不变 |
| 4. 重复逻辑收敛（已完成） | 合并原生目录的 `byActivity`、宽松字段读取及定位规则。UED 的协议标识校验只在产品内部复用 | 同时间排序、严格解析报错、搜索与深链语法差异、块级搜索及无结果状态都经测试覆盖 |

每阶段运行 `git diff --check`、`pnpm check`、`pnpm test` 和 `pnpm test:web`。[测试脚本](../package.json)已覆盖三种产品、公共层和 ESLint 规则，浏览器测试单独运行。第一阶段新增[文件版本](../src/shared/node/source.test.ts)、[单行遮盖](../src/shared/privacy.test.ts)和[产品路由](../src/shared/provider.test.ts)测试。第二阶段的[契约测试](../src/web/contracts.test.ts)覆盖编译期拒绝的组合及跨来源投影。第三阶段清理临时依赖授权，[规则测试](../eslint/architecture.test.js)持续核对剩余的入口。第四阶段补充[排序](../src/shared/catalog.test.ts)、[字段读取](../src/shared/fields.test.ts)、[定位](../src/shared/locator.test.ts)和[宿主排序与标识校验](../src/ued/catalog.test.ts)测试。

### 回归清单

- [x] **类型与依赖**　用 TypeScript AST 区分值导入和类型导入，检查公共层无反向依赖，浏览器入口的传递依赖不含 Node 模块。验证文件分支能取路径、宿主分支直接取路径会触发类型错误。复查两个 `.mjs` 入口及源码链接。
- [x] **判别联合**　用[契约测试](../src/web/contracts.test.ts)中的 `@ts-expect-error` 覆盖宿主传入文件分支、Claude 主会话缺少子目录摘要、错误回复携带结果和结构化行缺少 `location`。验证 Codex 产品标识缺省、Claude 块号为零、宿主附带原生来源、窗口索引为空和索引失败。检查内部标记不会出现在 HTTP 或离线 JSON 中。
- [x] **目录与身份**　覆盖 [Codex 多分支与归档](../src/codex/catalog.test.ts)、[Claude 重复 ID](../src/claude/catalog.test.ts)、同 UUID 跨产品隔离、UED 渐进索引，以及 `branch` 缺失、空串、未知值和无候选的响应。
- [x] **读取与保护**　覆盖 [Codex 前缀及解压](../src/codex/rollout.test.ts)、[Claude 子代理派发](../src/claude/source.test.ts)、[ACP 同号双向请求](../src/ued/protocol.test.ts)、[分片版本](../src/ued/changes.test.ts) 与 [补丁覆盖范围](../src/ued/coverage.test.ts)。非法输入、缺失、遮盖和空内容要能区分。
- [x] **缓存与协议**　覆盖 [并发、取消与淘汰](../src/codex/cache.test.ts)、[本机 API 访问限制](../src/codex/server.test.ts)、[按块检索和迟到子代理](../src/claude/server.test.ts)、[UED 双向关联及身份冲突](../src/ued/server.test.ts)。目录不得暴露分支路径，查询不得越过当前快照。
- [x] **阅读体验**　运行 [浏览器回归](../src/web/browser.test.ts) 验证切换、前进后退、刷新保留位置和关联跳转。用 [离线回放样本](../src/codex/replay.test.ts) 核对原文空白、中文偏移、脚本转义及脱网可读性。
