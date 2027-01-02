# @agent-insights/testing

使用与 Agent Insights 宿主一致的 API 2 发现、授权根读取、分批暂存和操作投影规则，验证合成目录中的插件输出。测试直接执行插件代码，请仅使用信任的插件与合成数据。

## 验证脚手架

使用 Node.js 22.23.2 或更高版本和支持 API 2 的 CLI，在空目录中创建[示例插件](https://github.com/georgehuan1994/Agent-Insights/blob/main/examples/my-agent/index.ts)。安装与 SDK 配套的测试工具。开发未发布的候选版本时，可用本地对应的 SDK、测试工具归档代替 npm 包，详见[独立安装流程](https://github.com/georgehuan1994/Agent-Insights/blob/main/CONTRIBUTING.md#本地打包)。

```sh
ainsights plugin create map-agent
cd map-agent
npm install --save-dev @agent-insights/testing tsx
```

将以下代码保存为 `plugin.test.ts` 并执行 `node --import tsx --test plugin.test.ts`。

```ts
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.ts";

test("根授权与批次快照", async () => {
    const root = resolve("fixtures");
    const initial = await readPlugin(plugin, root);
    assert.equal(initial.sessions.length, 1);
    assert.equal(initial.trace?.entities.length, 16);
    assert.deepEqual(initial.missing, ["archive"]);

    const result = await readPlugin(plugin, root, {
        roots: { archive: resolve("archive") },
        entryId: "archive:batch.log",
        signal: AbortSignal.timeout(5000),
    });
    assert.equal(result.sessions.length, 2);
    assert.equal(result.trace?.entities.length, 4);
    assert.equal(result.operations?.length, 2);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.unresolved, []);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.partial, []);
});
```

## 检查失败位置

在临时项目里，把第二行换成 `{"tasks":[null]}`，保留首行。用 `readPlugin` 打开时应收到 `ContractError`。核对 `code` 为 `source.format`，`args` 中的根内路径、行号和指针分别为 `demo.log`、`2`、`/tasks/0`。缺少整个数组时核对 `field: "tasks"`，此时没有任务指针。恢复原文件后再运行完整测试。

测试助手直接校验交付的批次。不要在断言前用 JSON 往返清除缺值或自定义属性。可选字段没有值时直接省略，运行时仍会拒绝显式的 `undefined`。

## 入口与断言

`readPlugin(plugin, root, options?)` 默认打开首个可用会话的 `preferred` 入口，未设置时取首个入口。`sessionId` 与 `entryId` 可独立指定。指定目标不存在时抛出 `testing.missingEntry`，只指定 `entryId` 且多个会话均匹配时抛出 `testing.ambiguousEntry`。传入 `roots` 授权附加的合成目录，传入 `signal` 可取消发现和还原。调用方负责管理这些目录。

| 返回字段 | 验证内容 |
| --- | --- |
| `sessions`、`missing`、`partial` | 全部目录项、缺失的可选根、未完成末行的位置 |
| `trace` | 通过收尾校验的全部原始实体、事实、证据、关系和原生引用 |
| `operations` | 各操作的独立尝试、请求与响应。没有操作的纯消息入口返回空数组 |
| `issues`、`unresolved` | 身份争议、引用诊断和未决原生关联。跨来源观察可能有合理的未决引用 |

没有可打开入口且未显式指定目标时，`trace`、`operations`、`issues` 与 `unresolved` 缺省。测试助手不发布快照，也不会自动执行分析器。

使用 `readAnalysis(plugin, view, signal?)` 向分析器提供实现 `IReadonlySnapshot` 的只读合成视图，检查它追加的 `measurements` 与 `diagnostics`。命令行 `ainsights plugin check ./map-agent --bind archive=./map-agent/archive` 还会执行实际的重复发现、回放和取消校验。

测试包的运行时入口为 `readPlugin` 和 `readAnalysis`。迁移旧测试时，把合成日志写到独立的临时根，显式选择会话和入口。原生格式的边界条件在产品自己的测试中核对。发布后的检索、统计与浏览器交互由宿主集成测试覆盖。

[插件开发教材](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/architecture/plugin-development.md) · [SDK](https://github.com/georgehuan1994/Agent-Insights/blob/main/packages/sdk/README.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
