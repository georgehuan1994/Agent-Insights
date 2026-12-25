# My Agent · 批次任务快照

这个示例仅从 `@agent-insights/sdk` 导入公开 API 2 契约。所有活动和文件都来自合成数据。请在仓库根目录使用与源码配套的 Node.js 22.23.2 或更高版本和 pnpm。

```sh
pnpm dev plugin check ./examples/my-agent
pnpm dev plugin check ./examples/my-agent --bind archive=./examples/my-agent/archive
pnpm dev plugin dev ./examples/my-agent --bind archive=./examples/my-agent/archive
```

| 入口 | 验证方式 |
| --- | --- |
| [默认根](fixtures/demo.log) | 4 批、16 条记录。搜索 `command:vitest` 查看复现和复测，`executionStatus:failed` 只返回失败尝试。文件页查看两处修订 |
| [可选根](archive/batch.log) | 显式绑定后增加 3 批、4 条记录。搜索 `action:plugin.my-agent.render file:sector-7 output:tiles-ready`，从结果跳回远端渲染请求。另一条命令失败，`command:terrain-check output:tiles-ready` 应为 0 |

每条日志是一行 JSON，包含一组 `tasks`。同一行中不同任务用 JSON 指针区分。仅首行包含目录标题。第二根没有授权时，默认根仍可独立工作。远端 URI 只用于检索，全程无需访问远端资源。

如需在独立目录中接入，使用配套 CLI 创建项目。生成器会根据所选 ID 替换动作名及[日语补译包](ja.json)的组件名。参阅[插件开发教材](../../docs/architecture/plugin-development.md)和[独立安装测试](../../tests/installation/m7-install.test.ts)。
