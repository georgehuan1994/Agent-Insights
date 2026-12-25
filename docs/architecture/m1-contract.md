# V3 · M1 插件契约与暂存协议

[设计依据](design-v3.md#sdk) · [阶段计划](design-v3.md#plan) · [M0 反例与基线](m0-baseline.md) · [SDK 定义](../../packages/sdk/index.ts)

M1 的交付边界是让插件独立交付有出处的事实，宿主验收后一次发布。一次提交包含多少个实体、多少个事实，均不能直接当作操作数。M0 三类产品的现有解析和统计口径保持原样。

## 1. 插件接入

以下例子使用本仓库的构建。先在仓库根执行 `pnpm build`。当前已发布版本及 `plugin create` 脚手架仍对应 API 1。新插件须同时声明包协议和代码协议。版本号分别表示插件自身版本、插件 API 和本地快照结构。

`reader/package.json`

```json
{
  "name": "reader",
  "type": "module",
  "version": "1.0.0",
  "agentInsights": { "id": "reader", "apiVersion": 2, "entry": "index.ts" }
}
```

`reader/index.ts`

```ts
import { definePlugin } from "@agent-insights/sdk";

export default definePlugin({
  id: "reader", name: "Reader", version: "1.0.0", apiVersion: 2,
  source: {
    /**
     * 从授权根枚举单文件会话
     * @param ctx 本次发现的只读服务
     */
    async *discover(ctx) {
      for await (const file of ctx.files.glob("*.jsonl")) yield ctx.session.fromFile(file);
    },
    /**
     * 按样本协议读取用户消息
     * @param ctx 当前入口的读取边界
     * @param entry 已发现的入口
     */
    async *open(ctx, entry) {
      for await (const row of ctx.jsonl(await ctx.files.resolve(entry))) {
        yield ctx.events.message({ role: "user", stage: "input", text: row.value.text, evidence: row.ref });
      }
    }
  }
});
```

在 `reader/fixtures/demo.jsonl` 写入一行合成记录 `{"text":"Hello"}`，在仓库根执行下列命令。

```sh
node dist/cli.mjs plugin check ./reader --manifest
node dist/cli.mjs plugin check ./reader
```

第一条命令输出 JSON 开发者清单，含版本、能力开关、已声明的逻辑根、消息、命名空间与展示贡献。它会导入模块，不调用 `discover`、`open` 或 `analyze`。清单只含声明，宿主不添加授权路径。第二条命令重复发现和还原入口，核对局部身份稳定性，运行声明的分析器并检查取消。独立分析器在此命令中使用空快照，还应当用有数据的合成快照测试实际输出。两条命令都只适用于可信代码。

### 根授权

- `ctx` 提供默认根 `default`。附加根须在 `roots` 声明 `id / required / purpose`。用途使用本插件的消息引用。声明和安装本身不增加文件访问授权。
- `plugin check` 与 `plugin dev` 接受多次 `--bind history=./history`。临时绑定不会写入用户安装配置。`--root` 仍指定默认根。
- 本机 `plugin enable reader --trust --bind history=./history` 和 `plugin confirm reader --trust --bind history=./history` 可保存授权。传入绑定时整体替换，不传时只继承仍有声明的授权，`--clear-bindings` 清空。缺少必需目录时拒绝切换并保留此前配置。
- `ctx.root(id)` 对不可用的可选根返回 `undefined`。目录状态中的 `unavailable` 和测试助手中的 `missing` 只列别名。读取时必需根丢失只影响对应来源。未声明的别名、跨根解析入口、越界路径和逃逸链接均会被拒绝。
- 本机插件以用户账户权限运行。上述边界约束宿主提供的读取服务，安装与信任仍按[插件安全说明](../plugins.md)执行。

## 2. 从批次到快照

| 时点 | 通过条件 | 失败行为 |
| --- | --- | --- |
| 安装与加载 | 静态检查包声明，加载后复核协议、身份与版本。`definePlugin` 和宿主都核验 API 2 声明。至少提供一种能力 | 例如 `plugin.apiVersion`、`plugin.packageVersion`、`message.reference`，在读取用户日志前停止 |
| 发现与打开 | 会话内入口 ID 唯一，可选的首选入口确实存在。标题用 `{raw}` 或 `{message}`，私有参数留在宿主 | `stage.invalidEntry`、`root.required`、`resource.path` |
| 暂存 | 异步迭代按批拉取。先检查可序列化、类型、角色、证据下标、范围和声明，再保存独立副本。实体、事实、参与者、文件、修订分别登记身份 | `stage.duplicateId`、`stage.invalidEvidence` 等。宿主提供所在集合和零基记录下标时，随错误返回 |
| 收尾 | 全批到齐后核验显式端点、方向、直接响应对象和已确认归属环。分别复核各根资源版本 | 悬空本地端点返回 `stage.danglingRef`。源内容不一致时从空暂存区重读一次，仍变化返回 `source.changed` |
| 发布 | 同一事务写入可浏览索引和带类型的协议表。父进程仅在任务仍有效且成功时将候选文件原子改名 | 失败或取消保留旧快照。先向 Worker 传递取消，500 毫秒宽限期后可强制终止。共享同一次构建的调用可各自退出 |
| 分析 | 绑定快照 ID，按集合读取独立副本，每页 1 至 2,000 条。只接受 `plugin.<id>.*` 下的读数和诊断，证据须与已发布的实体证据一致 | `snapshot.version`、`stage.analysisScope`、`analysis.evidence` 等。整批失败不修改来源，过期结果直接丢弃 |

**身份与展示分开。** 本地协议表保留原生键的命名空间、版本、作用域、原值以及局部 ID、显式端点、流和代际。即使标识恰好匹配凭据文本模式，也不能被遮盖、替换、合并或拒绝。浏览器入口键由完整来源范围生成，统一使用 Base64URL。原先因误匹配凭据格式而临时改用十六进制的少数旧入口链接需要重新打开。内部查询索引可以用摘要加速比较，不能拿摘要覆盖原生身份。对原始载荷、正文、自由格式扩展属性和错误文本单独处理凭据和内部内容。禁止在提交、报告和外部服务中暴露真实会话。

**证据与来源分开核验。** `ctx.jsonl` 返回根、相对路径、资源版本、物理行和解压后字节偏移。其他读取可用 `ctx.evidence(key)` 取得已读资源的定位。宿主复核实际读取范围、行首偏移和 JSON Pointer。内容块下标检查非负整数，原始块结构由插件解释。定位原文时再次核对读取版本，旧位置不可用时禁止跳转。

**本地引用与原生引用分开处理。** `relations` 的两端必须在同一入口内存在，允许先提交关系再提交端点。`references` 只要求起点存在、目标角色合理、键命名空间已声明。即使一个键没有命中或命中多个对象，也保留原始声明，等待后续关联阶段核定。M1 不按同文、时间或顺序猜配。

## 3. 验收与限制

[独立合成插件](../../tests/fixtures/m1/plugins.ts) 在 [Worker 集成测试](../../tests/m1-worker.test.ts) 中分别编译、加载。所有输入和候选快照只存放在临时目录。

| 样本 | 可以核对的结果 |
| --- | --- |
| 纯消息 | 从命名根读取进度发言，正文和发言阶段保留，事实表为空，旧版本的编辑器定位失效 |
| 内联执行 | 1 个实体保留请求、执行和回执 3 个事实。执行退出值只属于执行事实 |
| 分段回执 | 2 个实体共 4 个事实，两份回执均保留，终回执单独标记。关系先于端点跨批提交 |
| 独立分析器 | 分页读事实，展平的事实带所属实体 ID。修改副本不改变快照。伪造证据、版本过期和迟到结果均不污染来源 |
| 故障来源 | 重复 ID、坏引用、路径越界、协作式取消和强制终止后，旧数据库逐字节不变 |

其他验收见 [SDK](../../packages/sdk/api-v2.test.ts)、[读取服务](../../packages/engine/roots.test.ts)、[暂存](../../packages/engine/staging.test.ts)、[测试助手](../../packages/testing/api-v2.test.ts)、[实际 CLI 安装与授权](../../tests/m1-cli.test.ts)。插件开发可使用 [测试包](../../packages/testing/README.md) 的 `readPluginV2` 和 `readAnalysisV2`。

- API 1 和 API 2 分路加载，独立分析器只读取同协议快照。API 2 同时声明来源和分析时，分析器仅处理自身来源。官方插件和脚手架尚未迁移。
- M1 时 `operations` 只声明类型，分页返回 `snapshot.operationsUnavailable`。从 [M2](m2-operations.md) 起可读取规范身份、操作、状态与未决引用。
- 暂存和已读文本仍驻留进程内存，流式解压、磁盘暂存、压力验收及完整错误进度协议留给 M3。
- 当前工作台通过过渡索引显示实体和默认模板。协议表保留带类型的消息引用与参数。完整语言包解析、切换与统一界面留给后续阶段。
