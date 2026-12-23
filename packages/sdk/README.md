# @agent-insights/sdk

为 [Agent Insights](https://github.com/georgehuan1994/Agent-Insights/blob/main/README.md) 编写 TypeScript 插件。用 `definePlugin` 声明数据源，通过 `discover` 列出会话，再用 `open` 读取选中入口的活动、文件变更和原始证据。也可以用 `analyze` 为已有追踪补充指标或诊断。

## 从示例开始

使用 Node.js 22.23.2 或更高版本，在空目录中运行以下命令。

```sh
npm install -g @agent-insights/cli
ainsights plugin create cart-agent
ainsights plugin check ./cart-agent
ainsights plugin dev ./cart-agent --port 0
```

打开开发工作台后，可以查看合成的结算测试、失败记录和复测结果。修改 `cart-agent/index.ts` 可调试自己的解析逻辑。按 Ctrl+C 退出。

已有插件项目可以直接运行 `npm install @agent-insights/sdk`。入口文件应默认导出 `definePlugin(...)` 返回的插件对象，使用 `apiVersion: 1`，并保持 `id` 与包清单一致。

[插件开发教材](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/architecture/plugin-development.md) · [SDK 类型声明](https://github.com/georgehuan1994/Agent-Insights/blob/main/packages/sdk/index.ts) · [本地化](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/localization.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
