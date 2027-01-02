# @agent-insights/sdk

用公开的 TypeScript 契约为 [Agent Insights](https://github.com/georgehuan1994/Agent-Insights/blob/main/README.md) 接入会话来源或分析器。`definePlugin` 接受 `IPlugin` 声明。插件协议号 `apiVersion: 2` 与 CLI、SDK 和插件各自的包版本独立。

## 创建并验证插件

使用 Node.js 22.23.2 或更高版本，安装支持 API 2 的 CLI。若在仓库中验证候选版本，先运行 `pnpm build`，再将下列命令中的 `ainsights` 换成 `node dist/cli.mjs`。只对可信代码执行检查和开发命令，两者都会加载插件模块。

```sh
ainsights plugin create map-agent
ainsights plugin check ./map-agent --manifest
ainsights plugin check ./map-agent
ainsights plugin check ./map-agent --bind archive=./map-agent/archive
ainsights plugin dev ./map-agent --bind archive=./map-agent/archive --port 0
```

脚手架包含负坐标拾取的主样本、批次快照样本和独立日语词典。默认只发现一个入口和 16 条实体。显式绑定 `archive` 后共两个入口和 20 条实体。打开第二个入口可以看到两个交错请求，其中一个请求在同一条记录内失败，另一个请求分两次交付结果。

## 最小声明

在 `package.json` 中显式声明包名、版本、插件标识、入口及协议。下面的例子使用包内的 TypeScript 入口。

```json
{
  "name": "reader",
  "version": "1.0.0",
  "type": "module",
  "agentInsights": { "id": "reader", "entry": "index.ts", "apiVersion": 2 }
}
```

在项目中安装对应的 `@agent-insights/sdk` 后，将以下代码保存为 `index.ts`。在 `fixtures/messages.jsonl` 中写入一行合成记录 `{"text":"Hello"}`，即可用 `ainsights plugin check .` 验证。

```ts
import { definePlugin } from "@agent-insights/sdk";

export default definePlugin({
    id: "reader", name: "Reader", version: "1.0.0", apiVersion: 2,
    source: {
        async *discover(ctx) {
            for await (const file of ctx.files.glob("*.jsonl")) {
                yield ctx.session.fromFile(file);
            }
        },
        async *open(ctx, entry) {
            const path = await ctx.files.resolve(entry);
            for await (const { value, ref } of ctx.jsonl(path)) {
                if (typeof value?.text === "string") {
                    yield ctx.events.message({ role: "user", text: value.text, evidence: ref });
                }
            }
        }
    }
});
```

## 从记录到操作

从[教学插件](https://github.com/georgehuan1994/Agent-Insights/blob/main/examples/my-agent/index.ts)的 `discover`、`open` 和 `decode` 开始。四款官方插件也通过 `definePlugin` 声明来源。使用早期产品解码接口的项目请对照[源码迁移表](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/architecture/sdk-interface-refactoring.md#从旧源码迁移)更新类型和读取逻辑。

- `source.discover` 枚举轻量目录，`source.open` 读取一个入口，交付一个或多个 `ITraceBatch`。一次提交完整活动和它的事实。宿主收齐整个入口后统一核验并发布。原始记录按稳定 ID 定位，证据使用读取上下文签发的根与版本。只在实际需要时申请附加根，缺少可选根时保留其余来源。
- 通过 `IEntity.facts` 表达提议、请求、执行尝试、观察、回执和影响。保留每个角色自身的 ID，用有方向的 `ILink` 或原生键引用连接记录。关联、去重、统计和投影交由宿主完成。
- `messages` 提供组件内的默认文案与参数声明。用 `{ raw: text }` 保留原文，用 `{ message: { key, args } }` 引用生成的标题。扩展动作使用 `plugin.<id>.` 命名空间。
- `analyze(view, signal)` 可独立提供，或随来源一起声明。它读取已发布的 `IReadonlySnapshot`，只能分批追加独立读数和诊断。来源与分析器至少提供一项。

核对 `plugin check` 的结果、实际回放和制品摘要后，再按[安装与授权说明](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/plugins.md)启用插件。

[插件开发教材](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/architecture/plugin-development.md) · [示例插件](https://github.com/georgehuan1994/Agent-Insights/blob/main/examples/my-agent/index.ts) · [测试工具](https://github.com/georgehuan1994/Agent-Insights/blob/main/packages/testing/README.md) · [本地化](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/localization.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
