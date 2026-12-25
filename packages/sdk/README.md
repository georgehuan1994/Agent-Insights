# @agent-insights/sdk

为 [Agent Insights](https://github.com/georgehuan1994/Agent-Insights/blob/main/README.md) 编写 TypeScript 插件。用 `definePlugin` 声明数据源，通过 `discover` 列出会话，再用 `open` 读取选中入口的活动、文件变更和原始证据。也可以用 `analyze` 为已有追踪补充指标或诊断。

## API 2 开发预览

本仓库的 M1 构建支持 `apiVersion: 2`。在 `package.json` 的 `agentInsights` 和默认导出的 `definePlugin(...)` 中声明相同的协议号和 ID，插件版本与包版本一致。独立使用 `source` 或 `analyze`，也可以同时声明两者。

从仓库根目录运行 `pnpm build` 后，使用 `node dist/cli.mjs plugin check ./reader --manifest` 导出声明，或使用 `node dist/cli.mjs plugin check ./reader --root ./fixtures --bind history=./history` 实际回放合成样本。两个命令都会加载插件模块，请仅对可信项目执行。

参阅 [M1 开发与验收说明](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/architecture/m1-contract.md) 和 [独立来源与分析器样本](https://github.com/georgehuan1994/Agent-Insights/blob/main/tests/fixtures/m1/plugins.ts)。测试工具提供 `readPluginV2` 与 `readAnalysisV2`。操作投影留在后续阶段。

## 从 API 1 示例开始

使用 Node.js 22.23.2 或更高版本，在空目录中运行以下命令。

```sh
npm install -g @agent-insights/cli
ainsights plugin create cart-agent
ainsights plugin check ./cart-agent
ainsights plugin dev ./cart-agent --port 0
```

打开开发工作台后，可以查看合成的结算测试、失败记录和复测结果。修改 `cart-agent/index.ts` 可调试自己的解析逻辑。按 Ctrl+C 退出。

当前脚手架示例沿用 `apiVersion: 1`。已有 API 1 插件项目可以直接运行 `npm install @agent-insights/sdk`。入口文件应默认导出 `definePlugin(...)` 返回的插件对象，并保持 `id` 与包清单一致。

[插件开发教材](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/architecture/plugin-development.md) · [SDK 类型声明](https://github.com/georgehuan1994/Agent-Insights/blob/main/packages/sdk/index.ts) · [本地化](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/localization.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
