# @agent-insights/testing

在自动化测试中检查 Agent Insights 插件的会话发现、入口选择和追踪数据。使用合成样本即可运行，无需启动工作台。

## 测试 API 2 来源和分析器

`readPluginV2` 使用宿主的目录发现、授权根读取和分批暂存校验。下例假设插件声明了 `logs` 根，并发现了会话 `a.jsonl` 的 `recent` 入口。测试只使用本机合成目录，调用方负责准备及清理文件。

```ts
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { readPluginV2 } from "@agent-insights/testing";
import plugin from "./index.ts";

const { sessions, trace, missing, partial, operations, issues, unresolved } = await readPluginV2(plugin, resolve("fixtures/default"), {
    roots: { logs: resolve("fixtures/logs") },
    sessionId: "a.jsonl",
    entryId: "recent",
    signal: AbortSignal.timeout(5000),
});
assert.ok(sessions.length);
assert.ok(trace);
assert.ok(operations);
assert.deepEqual(issues, []);
assert.deepEqual(unresolved, []);
assert.deepEqual(missing, []);
assert.deepEqual(partial, []);
```

第三个参数及其中各项均可省略。默认打开首个可用会话的 `preferred` 入口，未设置时取首个入口。目录没有可用入口时 `trace` 缺省。指定的会话或入口不可用时抛出 `testing.missingEntry`。仅指定 `entryId` 且多个会话均匹配时抛出 `testing.ambiguousEntry`，补充 `sessionId` 即可区分。

`missing` 列出不可用的可选根别名，`partial` 提供还原过程中未完成末行的定位。只有通过完整校验才返回 `trace`，其中保留待关联的原生键。测试助手不会发布快照或自动运行插件的分析器。可另用 `readAnalysisV2(plugin, view, signal?)` 传入实现 SDK `IReadonlySnapshot` 的只读合成快照，检查分析器追加的 `measurements` 与 `diagnostics`。

M2 起，测试助手还会按宿主规则构建操作并核验归并后的关系。`operations` 包含各请求的独立响应和执行尝试，`issues` 列出身份争议及引用诊断，`unresolved` 保留未决原生引用。跨来源观察可以有预期内的未决引用，请按样本验证这些字段。没有可打开入口时三者均缺省，纯消息入口的操作为一个空数组。

## 测试 API 1 示例插件

使用 Node.js 22.23.2 或更高版本，在空目录中通过 CLI 创建[示例插件](https://github.com/georgehuan1994/Agent-Insights/blob/main/examples/my-agent/index.ts)。

```sh
npm install -g @agent-insights/cli
ainsights plugin create cart-agent
cd cart-agent
npm install --save-dev @agent-insights/testing tsx
```

将以下内容保存为 `plugin.test.ts`。

```ts
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.ts";

test("结算样本包含完整的执行过程", async () => {
    const { sessions, trace } = await readPlugin(plugin, resolve("fixtures"));
    assert.equal(sessions.length, 1);
    assert.equal(trace.entities.length, 16);
});
```

执行 `node --import tsx --test plugin.test.ts`。默认检查第一个可用入口，传入第三个参数 `entryId` 可以指定其他入口。测试会执行插件代码，请只加载可信项目。

## 从合成文件回放

使用 `readPluginFiles(plugin, files, entryId?)` 可把测试中的文本直接交给插件。键为使用正斜线的根内相对路径，值为 UTF-8 文本。每次调用创建独立临时目录，经过与 `readPlugin` 相同的发现、解析和校验，返回 `sessions` 与 `trace`。无论成功或失败，结束时都会删除临时文件。需要核对原始行时可使用传入的 `files` 和返回的证据定位。

仅使用合成材料。这个入口验证插件输出，发布后的检索与工作台交互由宿主集成测试另行检查。

[创建插件项目](https://github.com/georgehuan1994/Agent-Insights/blob/main/packages/sdk/README.md) · [插件开发教材](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/architecture/plugin-development.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
