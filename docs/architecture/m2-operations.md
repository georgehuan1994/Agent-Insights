# V3 · M2 操作关联、投影与统计

[设计与验收](design-v3.md#plan) · [M0 样本](m0-baseline.md) · [M1 暂存协议](m1-contract.md) · [SDK](../../packages/sdk/index.ts)

M2 打通一条 API 2 链路。用 [Claude 来源](../../plugins/claude-code/index.ts) 读取 M0 的合成会话，再用一个未登记的插件 ID 重放相同输入。两者应得到相同的操作、关系、状态和查询命中。另有不依赖 Claude 解析器的内联与分离交付测试。M2 阶段的验证入口已在 [M5](m5-plugins.md) 并入正式来源。

## 1. 从证据到操作

```mermaid
flowchart LR
  A[插件提交分批事实和引用] --> B[TraceStage 校验局部端点]
  B --> C[全量身份与原生引用解析]
  C --> D[主归属、响应、尝试、父级]
  D --> E[一次事务发布 SQLite]
  E --> F[SnapshotReader 按版本恢复投影]
  F --> G[统计与结构查询]
  F --> H[浏览器检查器定位原始端点]
  F --> I[显式联合两个有效版本]
  I --> G
```

1. [暂存](../../packages/engine/staging.ts) 检查格式、方向、局部引用和环路。直接响应和尝试的归属基数放到规范身份上校验。两个副本可以指向同一个请求，确实指向两个不同请求的直接确认关系报 `stage.ambiguousTarget`。
2. [身份解析](../../packages/engine/identity-v3.ts) 按角色与 `namespace / version / scope / value` 建候选组，默认版本为 1。复核来源流、参与者、显式阶段、动作参数和重试反证。仅同一身份或已确认 `sameAs` 可归并。保留所有局部成员，优先以当前历史中的稳定位置为代表。多个候选或缺失目标保留未决，筛选不重新绑定。仅有同文、相近时点或共同容器不足以合并。
3. [操作投影](../../packages/engine/projection.ts) 只沿唯一、确认的直接关系确定归属。请求、独立执行和孤立证据可分别成项。轮询归入运行实例对应操作，写入和取消保留独立操作。提议、观察、回执和影响按直接对象归属，共享对象保留引用。`reports` 只说明报告对象，`retries` 只说明重试，`contains / delegates` 只提供上下级。归并后重新检查环路。
4. 主请求独立判定主通道的唯一终回执。`IOperation.responses` 保留主请求、模型提议及每次轮询的响应，`attempts` 保留每个执行身份的起止时点和结果。一个请求有多个独立主通道终回执时标记冲突，响应耗时未知。只有身份唯一且结果矛盾时，交付可计入覆盖率，结果退出成功率分母。
5. [快照发布](../../packages/engine/snapshot-v2.ts) 在正文保护前计算身份和关系。原生 ID、作用域、字段值和证据位置不因展示处理而变化。原始批次的 `facts / relations / references` 与派生的 `identities / links / issues / unresolved / operations` 分表保留。分析器使用 `view.page` 按版本读表。[查询端](../../packages/engine/projection-reader.ts) 从同一版本恢复映射，分页、排序、过滤不重算配对。
6. [联合查询](../../packages/engine/workspace.ts) 仅接受两个显式指定且未过期的快照。先核对目录键与命名空间声明，再按[活动引用](../../packages/engine/joint.ts)的目标角色、完整键、消费者与提供者授权核对唯一候选。局部 ID 带来源前缀，原生键保留原值。仅补充本地无候选的关系，保留本地争议。换版、目录刷新和来源禁用会使旧联合不可用，本地快照仍独立。不会用观察推算执行。

API 1 过渡链路中，Claude 与 Codex 插件显式交付 `respondsTo`。旧工作台的单值 `peerId` 仅用于互相唯一的确认响应。单独的 `contains` 不再触发配对。API 2 的结构查询直接读取事实及其确认关系，支持多回执与同一实体内的多个事实。

## 2. 如何核对一条结果

本地服务在工作台打开入口后提供 `GET /api/operations` 和 `GET /api/statistics`。请求沿用工作台的 `x-agent-insights: 1` 请求头。API 1 没有这份投影，查询返回不可用。两种查询都需 `snapshot`，显式联合再给 `peer`。可重复指定 `history`、`actor`、`stream`、`source`，按 `subtree` 选操作及其后代。指定窗口时同时传入 `clock`、`start` 和 `end`，数值单位为毫秒。

| 参数 | 含义 |
| --- | --- |
| `unit` | 默认 `operation`。`entity` 按原始载体计，空查询含纯消息和辅助记录，`execution` 按规范尝试计。结构条件只匹配事实，完整正文列表仍从 `events` 读取 |
| `q` | 以同一事实、确认的直接请求及其响应、单次尝试和影响为范围。模型通道与控制请求各自匹配。不同子请求、尝试和推断候选不联合 |
| `sort` | `duration` 取主请求，`executionDuration` 取可唯一表示的尝试，`reportedDuration` 按来源和单位区分，多种口径须用 `reportedSource` 和必要的 `reportedUnit` 消歧。`order=desc` 降序，未知排最后 |
| `offset / limit` | 当前返回单位的零基偏移与页大小，默认 500，最多 2000。`total` 计翻页前的结果 |

[查询结果](../../packages/engine/operation-query.ts) 给出操作 ID、命中实体和事实、规范身份、证据下标及匹配字段。`context` 标识窗口外的上下文。`input:demo.ts output:line12` 对应 1 个操作、2 个命中端点。改为 `input:blocked.ts output:line12` 得到 0 个操作。检查器能往返请求、回执与同实体的读取影响，后退还原选择。共享链接目前仍以实体和证据下标定位。

## 3. 统计口径

[统计](../../packages/engine/statistics.ts) 默认选当前有效历史，包含主代理和子代理。历史分栏与已选范围并列，同一规范身份在联合总数中只计一次。按角色分别计提议、请求、尝试、观察、交付和确认影响。另列实体、发言、操作层级、目标、不同资源、修订、关系和未决引用。`facts` 记录有证据的基数，`metrics` 另列可用性。没有执行证明时显示无可用数据，不能据此断言实际执行了零次。

- 请求覆盖率的分母为声明可观察主通道的请求，分子为其中有唯一主通道终回执的请求。模型结果单独计算。不可观察与未知单列，分母为零时比例为空。
- 请求与各单位的执行成功率独立计算，分母仅含明确成功与失败。拒绝、取消、冲突、未决和未知单列。重试只计确认关系中不同的后继。
- 入口内使用半开区间。操作按锚点，原始时序按实体，执行按起点，其他事实按自身时点。窗外回执可以证明窗内提交的完整耗时，回执数按交付时点。执行工时裁剪后相加，忙碌时间在各时钟内取并集。
- 请求响应、执行跨度、来源上报分列。零毫秒有效。缺少唯一终回执、时间缺失、逆序或时钟不同时不补跨度。A3 的 `duration:>13s` 命中 1 次，`reportedDuration:>13s` 与 `executionDuration:>0` 均无命中。来源上报 11,107 ms，响应 16,198 ms，未发现独立执行证据。
- [读数](../../packages/engine/measurements.ts) 按来源、指标、单位、模式、范围分组。按去重键或稳定 ID 合并，有明确 `sourceOrder` 才按顺序更正。无序冲突不选末值。增量求和，累计按重置分段，仪表保留极值，估算独立。旧概览的修订和原始读数只取当前历史，协议表保留失效尾段与继承副本。

## 4. 验收与复现

| 用例 | 验证依据 |
| --- | --- |
| G01、G13、G16 | [Claude A2/A3 来源](../../tests/m2-claude-source.test.ts)、[SQLite 与非官方插件](../../tests/m2-operations.test.ts)、[实际工作台与 HTTP](../../tests/m2-operations.browser.ts) 核对逆序、双时长、内联与分离交付、选择和回跳 |
| G02–G05、G20 | [SQLite 回放](../../tests/m2-operations.test.ts) 核对分片、副本互补、冲突、权限通道、两种父子结构和不同尝试的回执不能拼接 |
| G06–G09 | [身份解析](../../packages/engine/identity-v3.test.ts)、[统计](../../packages/engine/statistics.test.ts) 与 SQLite 回放核对轮询、额外输入、重试、提议与卡片、晚到冲突。仅有轮询链而缺少原提交或执行时逐次保留 |
| G10 | [联合图](../../packages/engine/joint.test.ts) 与 [真实 Worker、工作区及快照](../../tests/m2-joint.test.ts) 核对两级授权、换版和禁用。宿主单开有 3 条观察和 3 条未决引用，显式联合后有 1 次执行、3 条观察、无未决引用 |
| G11、G12 | 身份、统计与 SQLite 回放核对回退、子代理、继承副本、发言双写、同文及同名端点隔离 |
| G17、G18 | 统计与 SQLite 回放核对跨窗覆盖率、工时并集、读数更正、累计重置和无序冲突 |
| G14、G15 部分 | 仅核对已声明的目标、范围、读取事实、修改与修订。静态命令解析和各产品的完整取证属于 M5 |

```powershell
pnpm build
node --import tsx --test packages/engine/identity-v3.test.ts packages/engine/joint.test.ts packages/engine/statistics.test.ts tests/m2-*.test.ts
node --import tsx --test --test-concurrency=1 tests/m2-operations.browser.ts
```

[插件测试助手](../../packages/testing/README.md) 的 `readPluginV2` 也会运行规范身份校验，返回 `operations / issues / unresolved`。它使用合成目录中的数据，不启动浏览器或发布快照。

## 5. 本阶段边界

- 联合范围限定两个不同插件提供的有效版本，保留最近一对索引。跨来源 `sameAs` 先保留候选并报告 `identity.externalSameAs`，不会改写两份快照各自的等价类。原生执行与宿主观察通过 `observes` 关联。不同修订 ID 分开保留，不按同路径、同内容推断同一修订。
- M2 在发布时构建 API 2 的来源投影，按需整体恢复到内存。操作查询采用有界页和偏移量。独立分析器的后到结果仍与来源快照分离，显示在概览，不改写来源事实统计。后续的紧凑索引与分段查询见 [M3 大入口资源控制与验收](m3-resources.md)。
- 浏览器验证使用独立构建的 API 2 样例和真实 CLI 服务。正式 Claude、Codex、Copilot 及宿主来源尚未整体迁移。M4 的语言包、M5 的产品解析、M6 的全视图统计与端点消费均未在本阶段交付。M0 的旧行为记录只代表对应基线。
